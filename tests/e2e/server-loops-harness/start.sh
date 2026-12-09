#!/bin/bash
# Usage: R=/path/to/repo tests/e2e/server-loops-harness/start.sh   then  node tests/e2e/server-loops.cjs desktop|mobile|nostorage
# Servers: site 8796 (the repo at $R), fake LM 1891 (bug-pass fake, "tools=N" makes N tool calls), mock ComfyUI 8789, helper 9190 (token modes-token)
H=${H:-/workspace/lmweb-server-tests}; mkdir -p $H; cd $H
R=${R:-/workspace/lmstudio-web}; M=/workspace/lmweb-modes-tests
pkill -f "server.js --port 9190" ; pkill -f "http.server 8796"; pkill -f "PORT=1891"; pkill -f "mock-comfy.mjs 8789"; [ -f fakelm.pid ] && kill $(cat fakelm.pid) 2>/dev/null; sleep 0.5
rm -rf home comfy; mkdir -p home/loras home/ws
python3 -c "import json; c=json.load(open('$M/helper-home/config.json')); c.pop('comfyVault',None); c['workspaceRoots']=['$H/home/ws']; c['loras']={'dir':'$H/home/loras'}; c['sillytavern']={'autostart':False}; c['comfyuiUrl']='http://127.0.0.1:8789'; c['allowedOrigins']=list(set(c.get('allowedOrigins',[])+['http://localhost:8796'])); json.dump(c,open('home/config.json','w'))"
(cd $R && setsid nohup python3 -m http.server 8796 --bind 127.0.0.1 > $H/site.log 2>&1 &)
PORT=1891 setsid nohup node $R/tests/e2e/bugpass-harness/fakelm.cjs > fakelm.log 2>&1 & echo $! > fakelm.pid
setsid nohup node $R/agent-server/test/mock-comfy.mjs 8789 $H/comfy > comfy.log 2>&1 &
setsid nohup node $R/agent-server/server.js --port 9190 --config $H/home/config.json --lmstudio-url http://127.0.0.1:1891 --comfyui-url http://127.0.0.1:8789 --origin http://localhost:8796 --no-sillytavern > helper.log 2>&1 &
sleep 3; ss -ltn | grep -E ":(8796|1891|8789|9190)\b"
