#!/bin/bash
# Servers for tests/e2e/ai-image.cjs: site 8396 (the repo clone), fake LM Studio 1496, mock ComfyUI 8389, helper 8999 (fresh home ./home).
cd /workspace/lmweb-ai-image-tests
R=/workspace/lmstudio-web; M=/workspace/lmweb-modes-tests
pkill -f "port 8999" ; pkill -f "http.server 8396"; pkill -f "lmweb-ai-image-tests/fakelm"; pkill -f "mock-comfy.mjs 8389"; sleep 0.5
rm -rf home comfy; mkdir -p home/ws
python3 -c "import json; c=json.load(open('$M/helper-home/config.json')); c.pop('comfyVault',None); c['workspaceRoots']=['/workspace/lmweb-ai-image-tests/home/ws']; c['sillytavern']['autostart']=False; c['comfyuiUrl']='http://127.0.0.1:8389'; c['allowedOrigins']=list(set(c.get('allowedOrigins',[])+['http://localhost:8396'])); json.dump(c,open('home/config.json','w'))"
(cd $R && nohup python3 -m http.server 8396 --bind 127.0.0.1 > /workspace/lmweb-ai-image-tests/site.log 2>&1 &)
nohup node /workspace/lmweb-ai-image-tests/fakelm.js > fakelm.log 2>&1 &
nohup node $R/agent-server/test/mock-comfy.mjs 8389 /workspace/lmweb-ai-image-tests/comfy > comfy.log 2>&1 &
nohup node $R/agent-server/server.js --port 8999 --config /workspace/lmweb-ai-image-tests/home/config.json --lmstudio-url http://127.0.0.1:1496 --comfyui-url http://127.0.0.1:8389 --origin http://localhost:8396 --no-sillytavern > helper.log 2>&1 &
sleep 2.5; ss -ltn | grep -E ":(8396|1496|8389|8999)\b"
