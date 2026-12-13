import { describe, expect, it } from 'vitest'

import { parseDidDocument } from '../src/identity.ts'

const DID = 'did:plc:ewvi7nxzyoun6zhxrhs64oiz'
const KEY = 'zQ3shXjHeiBuRCKmM36cuYnm7YEMzhGnCmCyW92sRJ9pribSF'

describe('parseDidDocument', () => {
  const doc = {
    id: DID,
    alsoKnownAs: ['at://Alice.Test'],
    verificationMethod: [
      { id: `${DID}#atproto`, type: 'Multikey', controller: DID, publicKeyMultibase: KEY },
    ],
    service: [
      {
        id: '#atproto_pds',
        type: 'AtprotoPersonalDataServer',
        serviceEndpoint: 'https://pds.test/',
      },
    ],
  }

  it('extracts the handle, PDS, and signing key', () => {
    expect(parseDidDocument(DID, doc)).toEqual({
      did: DID,
      handle: 'alice.test',
      pds: 'https://pds.test',
      signingKey: `did:key:${KEY}`,
    })
  })

  it('ignores verification methods other than a #atproto multikey', () => {
    const other = {
      ...doc,
      verificationMethod: [
        { id: '#other', type: 'Multikey', publicKeyMultibase: KEY },
        { id: '#atproto', type: 'JsonWebKey2020', publicKeyMultibase: KEY },
      ],
    }
    expect(parseDidDocument(DID, other).signingKey).toBeUndefined()
  })

  it('extracts a labeler’s #atproto_label key separately from #atproto', () => {
    const labeler = {
      id: DID,
      verificationMethod: [
        { id: `${DID}#atproto_label`, type: 'Multikey', controller: DID, publicKeyMultibase: KEY },
      ],
    }
    expect(parseDidDocument(DID, labeler)).toEqual({ did: DID, labelKey: `did:key:${KEY}` })
  })

  it('rejects a document for another DID', () => {
    expect(() => parseDidDocument('did:plc:someoneelse0000000000000', doc)).toThrow()
  })
})
