#!/bin/bash
# Usage: R=/path/to/repo H=/workspace/lmweb-pysetup-tests tests/e2e/pysetup-harness/start.sh   then  node tests/e2e/pysetup.cjs desktop|mobile|nostorage
# Servers: site 10296 (the repo at $R), fake LM 10292, mock ComfyUI 10289, helper 10291 (token modes-token) whose "Windows" is a
# pretend one read from $H/sim.json at every install (LMW_PYSETUP_SIM; the test rewrites it per scenario, results land in
# $H/sim.json.out.json) and whose pip/git steps are only printed (LMW_TRAINER_INSTALL_DRY). Stops only what it started (pid files).
H=${H:-/workspace/lmweb-pysetup-tests}; mkdir -p $H; cd $H
R=${R:-/workspace/lmweb-python}; M=/workspace/lmweb-modes-tests
for f in site fakelm comfy helper; do [ -f $f.pid ] && kill $(cat $f.pid) 2>/dev/null; done; sleep 0.5
rm -rf home comfy sim.json sim.json.out.json; mkdir -p home/ws
echo '{"platform":"win32","pathDirs":[],"pythons":[]}' > sim.json
python3 -c "import json; c=json.load(open('$M/helper-home/config.json')); [c.pop(k,None) for k in ('comfyVault','loraCreate','keepAwake')]; c['workspaceRoots']=['$H/home/ws']; c['sillytavern']={'autostart':False}; c['comfyuiUrl']='http://127.0.0.1:10289'; c['allowedOrigins']=list(set(c.get('allowedOrigins',[])+['http://localhost:10296'])); json.dump(c,open('home/config.json','w'))"
(cd $R && setsid nohup python3 -m http.server 10296 --bind 127.0.0.1 > $H/site.log 2>&1 & echo $! > $H/site.pid)
PORT=10292 setsid nohup node $R/tests/e2e/bugpass-harness/fakelm.cjs > fakelm.log 2>&1 & echo $! > fakelm.pid
setsid nohup node $R/agent-server/test/mock-comfy.mjs 10289 $H/comfy > comfy.log 2>&1 & echo $! > comfy.pid
LMW_PYSETUP_SIM=$H/sim.json LMW_TRAINER_INSTALL_DRY=1 \
setsid nohup node $R/agent-server/server.js --port 10291 --config $H/home/config.json --lmstudio-url http://127.0.0.1:10292 --comfyui-url http://127.0.0.1:10289 --origin http://localhost:10296 --no-sillytavern --no-panic-window > helper.log 2>&1 & echo $! > helper.pid
sleep 3; ss -ltn | grep -E ":(10296|10292|10289|10291)\b"
