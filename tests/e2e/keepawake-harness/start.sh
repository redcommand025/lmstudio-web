#!/bin/bash
# Usage: R=/path/to/repo H=/workspace/lmweb-keepawake-tests tests/e2e/keepawake-harness/start.sh   then  node tests/e2e/keepawake.cjs desktop|mobile|nostorage
# Servers: site 10196 (the repo at $R), fake LM 10192, mock ComfyUI 10189, helper 10191 (token modes-token) that PRETENDS to be
# Windows (LMW_KEEPAWAKE_PLATFORM=win32) and "starts PowerShell" = agent-server/test/fake-powershell.mjs (logs to $H/ps.log), grace 4 s.
# Stops only what it started before (pid files); never a broad pkill.
H=${H:-/workspace/lmweb-keepawake-tests}; mkdir -p $H; cd $H
R=${R:-/workspace/lmweb-keepawake}; M=/workspace/lmweb-modes-tests
for f in site fakelm comfy helper; do [ -f $f.pid ] && kill $(cat $f.pid) 2>/dev/null; done; sleep 0.5
rm -rf home comfy ps.log; mkdir -p home/ws
python3 -c "import json; c=json.load(open('$M/helper-home/config.json')); [c.pop(k,None) for k in ('comfyVault','loraCreate','keepAwake')]; c['workspaceRoots']=['$H/home/ws']; c['sillytavern']={'autostart':False}; c['comfyuiUrl']='http://127.0.0.1:10189'; c['allowedOrigins']=list(set(c.get('allowedOrigins',[])+['http://localhost:10196'])); json.dump(c,open('home/config.json','w'))"
(cd $R && setsid nohup python3 -m http.server 10196 --bind 127.0.0.1 > $H/site.log 2>&1 & echo $! > $H/site.pid)
PORT=10192 setsid nohup node $R/tests/e2e/bugpass-harness/fakelm.cjs > fakelm.log 2>&1 & echo $! > fakelm.pid
setsid nohup node $R/agent-server/test/mock-comfy.mjs 10189 $H/comfy > comfy.log 2>&1 & echo $! > comfy.pid
LMW_KEEPAWAKE_PLATFORM=win32 LMW_KEEPAWAKE_EXE=$R/agent-server/test/fake-powershell.mjs LMW_KEEPAWAKE_GRACE_MS=${GRACE_MS:-4000} FAKE_PS_LOG=$H/ps.log \
setsid nohup node $R/agent-server/server.js --port 10191 --config $H/home/config.json --lmstudio-url http://127.0.0.1:10192 --comfyui-url http://127.0.0.1:10189 --origin http://localhost:10196 --no-sillytavern --no-panic-window > helper.log 2>&1 & echo $! > helper.pid
sleep 3; ss -ltn | grep -E ":(10196|10192|10189|10191)\b"
