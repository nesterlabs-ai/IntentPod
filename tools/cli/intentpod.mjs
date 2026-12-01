#!/usr/bin/env node
import { main } from './nesterai.mjs'

main().catch(error => { console.error(`IntentPod: ${error.message}`); process.exitCode = 1 })
