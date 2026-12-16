#!/usr/bin/env node
import { App } from 'aws-cdk-lib'

import { addStacks } from '../lib/app.ts'
import { devConfig } from '../lib/config.ts'

const app = new App()
const alertEmail: unknown = app.node.tryGetContext('alertEmail')
addStacks(app, {
  ...devConfig,
  alertEmail: typeof alertEmail === 'string' && alertEmail !== '' ? alertEmail : undefined,
})
app.synth()
