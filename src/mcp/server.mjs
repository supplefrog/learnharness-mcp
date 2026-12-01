// SPDX-License-Identifier: AGPL-3.0-only
// Standard local MCP entry. Access is an explicit operator connection grant,
// not a tool parameter,self-reported native owner or environment alias.
import {start} from '../t3/server.mjs';
// This file is an executable,not the library export. No platform-specific
// argv/path equality can silently prevent a valid standard MCP launch.
const a=process.argv.slice(2);
if(a.length!==8||a[0]!=='--config'||a[2]!=='--sdk-root'||a[4]!=='--host'||a[6]!=='--access'||
  !['codex','hermes','generic'].includes(a[5])||a[7]!=='connection')throw new Error('Use --config <enrollment> --sdk-root <existing SDK> --host <codex|hermes|generic> --access connection.');
start(a[1],a[3],{host:a[5],accessPolicy:'connection'}).catch(()=>{console.error('Learning MCP stopped;reconcile outcome before repeating.');process.exitCode=1;});
