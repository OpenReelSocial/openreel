import { Match } from 'aws-cdk-lib/assertions'
import { describe, expect, it } from 'vitest'

import { devConfig } from '../lib/config.ts'
import { actionsOf, allowStatements, synthesize } from './support.ts'

const { dev, certificate } = synthesize()

describe('host exposure', () => {
  it('opens only HTTP and HTTPS, and never SSH', () => {
    const groups = dev.findResources('AWS::EC2::SecurityGroup')
    const ingress = Object.values(groups).flatMap(
      (group) =>
        (group as { Properties: { SecurityGroupIngress?: { FromPort: number }[] } }).Properties
          .SecurityGroupIngress ?? [],
    )
    expect(ingress.map((rule) => rule.FromPort).sort()).toEqual([443, 80])
    expect(dev.findResources('AWS::EC2::SecurityGroupIngress')).toEqual({})
  })

  it('admits web traffic from anywhere on 80 and 443 over TCP only', () => {
    const groups = Object.values(dev.findResources('AWS::EC2::SecurityGroup')) as {
      Properties: { SecurityGroupIngress?: Record<string, unknown>[] }
    }[]
    const ingress = groups.flatMap((group) => group.Properties.SecurityGroupIngress ?? [])
    expect(
      ingress.map(({ CidrIp, IpProtocol, FromPort, ToPort }) => ({
        CidrIp,
        IpProtocol,
        FromPort,
        ToPort,
      })),
    ).toEqual([
      { CidrIp: '0.0.0.0/0', IpProtocol: 'tcp', FromPort: 80, ToPort: 80 },
      { CidrIp: '0.0.0.0/0', IpProtocol: 'tcp', FromPort: 443, ToPort: 443 },
    ])
  })

  it('gives the host no SSH key pair; shell access is through SSM only', () => {
    const instances = Object.values(dev.findResources('AWS::EC2::Instance')) as {
      Properties: Record<string, unknown>
    }[]
    expect(instances).toHaveLength(1)
    expect(instances[0]?.Properties['KeyName']).toBeUndefined()
    expect(dev.findResources('AWS::EC2::KeyPair')).toEqual({})
    dev.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: Match.objectLike({
        Statement: [Match.objectLike({ Principal: { Service: 'ec2.amazonaws.com' } })],
      }),
      ManagedPolicyArns: Match.arrayWith([
        Match.objectLike({
          'Fn::Join': Match.arrayWith([
            Match.arrayWith([Match.stringLikeRegexp('AmazonSSMManagedInstanceCore')]),
          ]),
        }),
      ]),
    })
  })

  it('requires IMDSv2', () => {
    dev.hasResourceProperties('AWS::EC2::LaunchTemplate', {
      LaunchTemplateData: { MetadataOptions: { HttpTokens: 'required' } },
    })
  })

  it('encrypts a pinned-size gp3 root volume', () => {
    dev.hasResourceProperties('AWS::EC2::Instance', {
      ImageId: devConfig.hostAmi,
      InstanceType: devConfig.instanceType,
      BlockDeviceMappings: [
        {
          DeviceName: '/dev/sda1',
          Ebs: { Encrypted: true, VolumeType: 'gp3', VolumeSize: devConfig.hostVolumeGiB },
        },
      ],
    })
  })

  it('sends container logs to CloudWatch from first boot', () => {
    const instance = Object.values(dev.findResources('AWS::EC2::Instance'))[0]
    expect(JSON.stringify(instance)).toContain('awslogs')
  })
})

describe('IAM', () => {
  const statements = allowStatements(dev)

  it('never grants a wildcard action', () => {
    for (const statement of statements) {
      for (const action of actionsOf(statement)) {
        expect(action).not.toBe('*')
        expect(action).not.toMatch(/^[a-z0-9]+:\*$/)
      }
    }
  })

  it('uses "*" resources only for APIs without resource-level permissions', () => {
    const allowed = new Set([
      'ecr:GetAuthorizationToken',
      'cloudwatch:PutMetricData',
      'ssm:GetCommandInvocation',
      'ssm:ListCommandInvocations',
    ])
    for (const statement of statements.filter((s) => s.Resource === '*')) {
      for (const action of actionsOf(statement)) {
        expect(allowed).toContain(action)
      }
    }
  })

  it('limits metric publishing to the CloudWatch agent namespace', () => {
    const putMetric = statements.find((s) => actionsOf(s).includes('cloudwatch:PutMetricData'))
    expect(putMetric?.Condition).toEqual({ StringEquals: { 'cloudwatch:namespace': 'CWAgent' } })
  })

  it('lets only main and the protected deploy environment assume the deploy role', () => {
    dev.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'openreel-dev-github-deploy',
      MaxSessionDuration: 3600,
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Action: 'sts:AssumeRoleWithWebIdentity',
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                // This repository's tokens use GitHub's immutable subject form.
                'token.actions.githubusercontent.com:sub': [
                  'repo:OpenReelSocial@321618312/openreel@1348002581:ref:refs/heads/main',
                  'repo:OpenReelSocial@321618312/openreel@1348002581:environment:aws-dev',
                  'repo:OpenReelSocial/openreel:ref:refs/heads/main',
                  'repo:OpenReelSocial/openreel:environment:aws-dev',
                ],
              },
            },
          },
        ],
      },
    })
  })

  it('trusts only EC2 for the host role and only GitHub OIDC for the deploy role', () => {
    const roles = dev.findResources('AWS::IAM::Role') as Record<
      string,
      {
        Properties: {
          AssumeRolePolicyDocument: { Statement: { Principal: Record<string, unknown> }[] }
        }
      }
    >
    const principals = Object.fromEntries(
      Object.entries(roles).map(([id, role]) => [
        id.replace(/[0-9A-F]{8}$/, ''),
        role.Properties.AssumeRolePolicyDocument.Statement.map((s) => s.Principal),
      ]),
    )
    expect(Object.keys(principals).sort()).toEqual(['DeployAccessRole', 'HostRole'])
    expect(principals['HostRole']).toEqual([{ Service: 'ec2.amazonaws.com' }])
    expect(JSON.stringify(principals['DeployAccessRole'])).toMatch(
      /^\[\{"Federated":\{"Ref":"DeployAccessGitHubOidc[0-9A-F]+"\}\}\]$/,
    )
  })

  it('creates no IAM users or long-lived access keys', () => {
    expect(dev.findResources('AWS::IAM::User')).toEqual({})
    expect(dev.findResources('AWS::IAM::AccessKey')).toEqual({})
    expect(certificate.findResources('AWS::IAM::User')).toEqual({})
  })

  it('trusts GitHub tokens only for this audience', () => {
    dev.hasResourceProperties('AWS::IAM::OIDCProvider', {
      Url: 'https://token.actions.githubusercontent.com',
      ClientIdList: ['sts.amazonaws.com'],
    })
  })

  it('gives command execution on the host to the deploy role alone', () => {
    const policies = Object.values(dev.findResources('AWS::IAM::Policy')) as {
      Properties: {
        Roles: unknown[]
        PolicyDocument: { Statement: Parameters<typeof actionsOf>[0][] }
      }
    }[]
    const holders = policies.filter((policy) =>
      policy.Properties.PolicyDocument.Statement.some(
        (s) => s.Effect === 'Allow' && actionsOf(s).includes('ssm:SendCommand'),
      ),
    )
    expect(holders).toHaveLength(1)
    expect(JSON.stringify(holders[0]?.Properties.Roles)).toMatch(/DeployAccessRole/)
  })

  it('lets the deploy role do nothing beyond images and host commands', () => {
    const policies = Object.values(dev.findResources('AWS::IAM::Policy')) as {
      Properties: {
        Roles: unknown[]
        PolicyDocument: { Statement: Parameters<typeof actionsOf>[0][] }
      }
    }[]
    const deploy = policies.filter((policy) =>
      JSON.stringify(policy.Properties.Roles).includes('DeployAccessRole'),
    )
    const actions = deploy.flatMap((policy) =>
      policy.Properties.PolicyDocument.Statement.flatMap((s) => actionsOf(s)),
    )
    expect(actions.length).toBeGreaterThan(0)
    for (const action of actions) expect(action).toMatch(/^(ecr|ssm):/)
  })

  it('lets the deploy role run commands only through AWS-RunShellScript on the host', () => {
    const sendCommand = statements.find((s) => actionsOf(s).includes('ssm:SendCommand'))
    const resources = JSON.stringify(sendCommand?.Resource)
    expect(resources).toContain('document/AWS-RunShellScript')
    expect(resources).toContain(':instance/')
    expect(resources).not.toContain('"*"')
  })

  it('scopes host secret reads to the environment parameter path', () => {
    const read = statements.find((s) => actionsOf(s).includes('ssm:GetParametersByPath'))
    expect(JSON.stringify(read?.Resource)).toContain('parameter/openreel/dev/*')
  })
})

describe('media', () => {
  it('blocks all public access to the bucket', () => {
    dev.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
    })
  })

  it('lets only this CloudFront distribution read, over TLS', () => {
    dev.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
          Match.objectLike({
            Effect: 'Allow',
            Action: 's3:GetObject',
            Principal: { Service: 'cloudfront.amazonaws.com' },
            Condition: { StringEquals: { 'AWS:SourceArn': Match.anyValue() } },
          }),
        ]),
      },
    })
    dev.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1)
  })

  it('lets the host invalidate only the media distribution', () => {
    const statements = Object.values(dev.findResources('AWS::IAM::Policy')).flatMap(
      (policy) =>
        (policy as { Properties: { PolicyDocument: { Statement: Record<string, unknown>[] } } })
          .Properties.PolicyDocument.Statement,
    )
    const invalidations = statements.filter((statement) =>
      [statement['Action']].flat().includes('cloudfront:CreateInvalidation'),
    )
    expect(invalidations).toHaveLength(1)
    expect(JSON.stringify(invalidations[0]?.['Resource'])).toContain('distribution/')
    expect(JSON.stringify(invalidations[0]?.['Resource'])).toContain('MediaDistribution')
  })

  it('serves the media hostname over HTTPS only', () => {
    dev.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        Aliases: [devConfig.mediaDomain],
        ViewerCertificate: Match.objectLike({ MinimumProtocolVersion: 'TLSv1.2_2021' }),
        DefaultCacheBehavior: Match.objectLike({ ViewerProtocolPolicy: 'redirect-to-https' }),
      }),
    })
  })

  it('encrypts stored media at rest', () => {
    const media = Object.entries(dev.findResources('AWS::S3::Bucket')).filter(([id]) =>
      id.startsWith('MediaBucket'),
    )
    expect(media).toHaveLength(1)
    expect(media[0]?.[1]).toMatchObject({
      Properties: {
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
          ],
        },
      },
    })
  })

  it('delivers video only through CloudFront reading the bucket with Origin Access Control', () => {
    dev.resourceCountIs('AWS::CloudFront::Distribution', 1)
    dev.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        Origins: [
          Match.objectLike({
            DomainName: {
              'Fn::GetAtt': [Match.stringLikeRegexp('^MediaBucket'), 'RegionalDomainName'],
            },
            OriginAccessControlId: Match.anyValue(),
            // No legacy Origin Access Identity, which would need a bucket grant.
            S3OriginConfig: { OriginAccessIdentity: '' },
          }),
        ],
        DefaultCacheBehavior: Match.objectLike({ AllowedMethods: ['GET', 'HEAD', 'OPTIONS'] }),
      }),
    })
    // No S3 static website endpoint, which would bypass the CDN.
    for (const bucket of Object.values(dev.findResources('AWS::S3::Bucket'))) {
      expect(JSON.stringify(bucket)).not.toContain('WebsiteConfiguration')
    }
  })

  it('keeps the bucket if the stack is deleted', () => {
    dev.hasResource('AWS::S3::Bucket', { DeletionPolicy: 'Retain' })
  })

  it('validates the media certificate through DNS', () => {
    certificate.hasResourceProperties('AWS::CertificateManager::Certificate', {
      DomainName: devConfig.mediaDomain,
      ValidationMethod: 'DNS',
    })
  })
})

describe('backups', () => {
  const buckets = dev.findResources('AWS::S3::Bucket', {
    Properties: { VersioningConfiguration: { Status: 'Enabled' } },
  })
  const [backupBucketId, backupBucket] = Object.entries(buckets)[0] ?? []

  it('keeps a private, encrypted, versioned bucket for 30 days, even past stack deletion', () => {
    expect(Object.keys(buckets)).toHaveLength(1)
    expect(backupBucket).toMatchObject({
      DeletionPolicy: 'Retain',
      Properties: {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
          ],
        },
        LifecycleConfiguration: {
          Rules: [
            expect.objectContaining({
              ExpirationInDays: 30,
              NoncurrentVersionExpiration: { NoncurrentDays: 30 },
              Status: 'Enabled',
            }),
          ],
        },
      },
    })
  })

  it('lets only the host role write, and nothing delete', () => {
    const policies = Object.values(dev.findResources('AWS::IAM::Policy')) as {
      Properties: {
        Roles: unknown[]
        PolicyDocument: { Statement: { Action: string | string[]; Resource: unknown }[] }
      }
    }[]
    const touching = policies.flatMap((policy) =>
      policy.Properties.PolicyDocument.Statement.filter((statement) =>
        JSON.stringify(statement.Resource).includes(backupBucketId!),
      ).map((statement) => ({ roles: policy.Properties.Roles, statement })),
    )
    const writes = touching.filter(({ statement }) =>
      actionsOf(statement as never).some((action) => action.startsWith('s3:PutObject')),
    )
    expect(writes).not.toHaveLength(0)
    for (const { roles } of writes) {
      expect(JSON.stringify(roles)).toMatch(/HostRole/)
      expect(roles).toHaveLength(1)
    }
    for (const { statement } of touching) {
      for (const action of actionsOf(statement as never)) {
        expect(action).not.toMatch(/^s3:Delete/)
      }
    }
  })

  it('denies requests without TLS', () => {
    dev.hasResourceProperties('AWS::S3::BucketPolicy', {
      Bucket: { Ref: backupBucketId },
      PolicyDocument: {
        Statement: [
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ],
      },
    })
  })
})
