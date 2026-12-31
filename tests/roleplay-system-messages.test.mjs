import test from "node:test";
import assert from "node:assert/strict";
import * as RP from "../roleplay-core.js";

const m = (role, content) => ({ role, content });

function valid(out) {
  assert.equal(out[0].role, "system");
  assert.equal(out.filter((x) => x.role === "system" || x.role === "developer").length, 1);
  assert.ok(out.length >= 2);
  for (let i = 1; i < out.length; i++) {
    assert.equal(out[i].role, i % 2 === 1 ? "user" : "assistant", JSON.stringify(out));
  }
}

test("normalizer merges leading system messages in order and keeps one at index 0", () => {
  const out = RP.normalizeChatMessages([m("system","A"), m("system","B"), m("user","Hi")]);
  assert.deepEqual(out, [m("system","A\n\nB"), m("user","Hi")]);
  const missing = RP.normalizeChatMessages([m("user","Hi")]);
  valid(missing);
  assert.deepEqual(missing[1], m("user","Hi"));
  valid(RP.normalizeChatMessages([m("system","Only instructions")]));
  valid(RP.normalizeChatMessages([]));
});

test("normalizer converts middle system messages to bracketed user notes", () => {
  const out = RP.normalizeChatMessages([
    m("system","Base"), m("user","Hello"), m("assistant","Hi"),
    m("system","Keep the tension."), m("user","Continue"), m("assistant","Yes"),
    m("system","*Rain begins.*"), m("assistant","Look outside"),
  ]);
  valid(out);
  assert.equal(out[3].content, "[OOC note: Keep the tension.]\n\nContinue");
  assert.deepEqual(out.slice(4), [m("assistant","Yes"), m("user","[Scene note: *Rain begins.*]"), m("assistant","Look outside")]);
});

test("normalizer merges consecutive turns, starts with user, and does not mutate input", () => {
  const input = [m("system","Base"), m("assistant","Welcome"), m("assistant","Come in"), m("user","A"), m("user","B")];
  const copy = structuredClone(input);
  const out = RP.normalizeChatMessages(input);
  valid(out);
  assert.deepEqual(out.slice(1), [
    m("user","[Scene note: Begin the roleplay.]"),
    m("assistant","Welcome\n\nCome in"),
    m("user","A\n\nB"),
  ]);
  assert.deepEqual(input, copy);
  assert.deepEqual(RP.normalizeChatMessages(out), out);
});

test("normalizer preserves multimodal content", () => {
  const img = { type:"image_url", image_url:{url:"data:image/png;base64,AA"} };
  const out = RP.normalizeChatMessages([m("system","Base"), m("user",[{type:"text",text:"Look"},img]), m("system","Note")]);
  valid(out);
  assert.ok(out[1].content.some((p) => p === img || p.image_url === img.image_url || JSON.stringify(p) === JSON.stringify(img)));
  assert.match(JSON.stringify(out[1].content), /OOC note: Note/);
});

test("tail identity reminder and regeneration reminder are final user content", () => {
  const a = {id:"a",name:"Jenny"}, b = {id:"b",name:"Lucy"};
  const group = {members:[{character_id:"a"},{character_id:"b"}]};
  for (const ending of [[], [m("assistant","Lucy waits.")]]) {
    const history = [
      {id:"1",role:"user",content:"I'm home"},
      ...ending.map((x) => ({id:"2",...x,speaker_id:"b",speaker_name:"Lucy"})),
    ];
    const built = RP.buildRoleplayPrompt({character:b,group,groupMembers:[a,b],messages:history});
    for (const strict of [false,true]) {
      const out = RP.normalizeChatMessages(built.messages,{strict});
      valid(out);
      assert.equal(out.at(-1).role,"user");
      assert.match(out.at(-1).content,/\[OOC note: Now write Lucy's next reply, as Lucy only/);
      const retry = RP.normalizeChatMessages(RP.identityRetryMessages(built.messages,"Lucy","Jenny"),{strict});
      valid(retry);
      assert.match(retry.at(-1).content,/\[OOC note: Identity reminder: You are Lucy/);
    }
  }
  const legacy = RP.normalizeChatMessages([m("system","Base"),m("user","Hi"),m("system","[Now write Lucy's next reply, as Lucy only. Do not write as anyone else.]")]);
  assert.deepEqual(legacy.at(-1),m("user","Hi\n\n[OOC note: Now write Lucy's next reply, as Lucy only. Do not write as anyone else.]"));
});

test("strict normalization moves later system content into the first system message", () => {
  const out = RP.normalizeChatMessages([m("system","Base"),m("user","Hi"),m("system","Middle"),m("assistant","Hello")],{strict:true});
  valid(out);
  assert.equal(out[0].content,"Base\n\nMiddle");
  assert.equal(out.at(-1).role,"user");
});

for (const tpl of Object.keys(RP.TEMPLATE_PRESETS)) {
  for (const kind of ["group swap","group join","1:1"]) {
    test("every roleplay prompt builder is template-safe (" + tpl + ", " + kind + ")", () => {
      const a = {id:"a",name:"Jenny",description:"Jenny likes books.",depth_prompt:{prompt:"DEPTH-INJECTION",depth:2,role:"system"},post_history_instructions:"POST-HISTORY"};
      const b = {id:"b",name:"Lucy",description:"Lucy likes cooking."};
      const group = kind === "1:1" ? null : {id:"g",join_mode:kind.endsWith("swap")?"swap":"join",members:[{character_id:"a"},{character_id:"b"}]};
      const members = group ? [a,b] : [];
      const messages = [
        {id:"1",role:"assistant",speaker_id:"a",speaker_name:"Jenny",content:"Welcome home."},
        {id:"2",role:"user",speaker_name:"Boe",content:"I brought groceries."},
        {id:"3",role:"system",is_system:true,speaker_name:"Scene",content:"*The lights flicker.*"},
        {id:"4",role:"assistant",speaker_id:"b",speaker_name:"Lucy",content:"Lucy was absent.",extra:{whisper_to:"a"}},
        {id:"5",role:"user",speaker_name:"Boe",content:"Can you help?"},
      ];
      const persona={name:"Boe",description:"PERSONA-INJECTION",position:"at_depth",depth:3,role:"system"};
      const authorNote={text:"AUTHOR-INJECTION",depth:1,frequency:1,role:"system"};
      const lorebooks=[{id:"l",name:"Lore",entries:[{uid:1,constant:true,content:"LORE-INJECTION",position:"at_depth",depth:0,role:"system"}]}];
      const storyState=RP.normalizeStoryState({settings:{characterSpaces:true,perceptionLimits:true}});
      const common={character:a,group,groupMembers:members,persona,messages,lorebooks,authorNote,summary:"SUMMARY-INJECTION",storyState};
      const outputs={};
      for (const mode of ["normal","continue","impersonate"]) {
        const built=RP.buildRoleplayPrompt({...common,templatePreset:tpl,mode,summarySettings:{position:"at_depth",depth:2},
          naturalSettings:RP.normalizeNaturalSettings({perCharKnowledge:true},{})});
        for (const token of ["AUTHOR-INJECTION","LORE-INJECTION","DEPTH-INJECTION","PERSONA-INJECTION","SUMMARY-INJECTION","POST-HISTORY"]) {
          assert.ok(built.messages.some((x)=>String(x.content).includes(token)),mode+" includes "+token);
        }
        outputs[mode]=built.messages;
      }
      outputs.before=RP.buildRoleplayPrompt({...common,templatePreset:tpl,summarySettings:{position:"before_chat"}}).messages;
      outputs.identity=RP.identityRetryMessages(outputs.normal,"Jenny","Lucy");
      const decGroup=group || {members:[]};
      const side={
        narrator:()=>RP.buildNarratorPrompt(common),
        summary:()=>RP.buildSummaryMessages("",messages),
        speaker:()=>RP.buildSpeakerDecisionPrompt({group:decGroup,charactersById:new Map([["a",a],["b",b]]),messages}),
        relationship:()=>RP.buildRelationshipSuggestPrompt({groupMembers:[a,b],messages,persona}),
        extraction:()=>RP.buildExtractionPrompt({recentMessages:messages,characters:[a,b],storyState}),
        proactive:()=>RP.buildProactiveActionPrompt({char:a,space:{},recentMessages:messages,presentChars:[a,b]}),
        world:()=>RP.buildWorldEventPrompt({recentMessages:messages}),
        followup:()=>RP.buildFollowUpPrompt({candidates:[a,b],messages}),
      };
      for (const [name,fn] of Object.entries(side)) {
        const value=fn();
        outputs[name]=Array.isArray(value)?value:value.messages;
      }
      for (const [name,input] of Object.entries(outputs)) {
        for (const strict of [false,true]) {
          const out=RP.normalizeChatMessages(input,{strict});
          valid(out);
          for (const original of input) {
            const text=String(original.content ?? "");
            if (!text.trim()) continue;
            const combined=out.map((x)=>typeof x.content==="string"?x.content:JSON.stringify(x.content)).join("\n");
            // Identity reminders from a legacy system message lose only their outer brackets.
            assert.ok(combined.includes(text) || (text.startsWith("[") && combined.includes(text.slice(1))),
              name+" preserves content: "+text.slice(0,100));
          }
        }
      }
    });
  }
}

const failure = (message) => new Response(JSON.stringify({error:{code:500,message,type:"server_error"}}),{status:500,headers:{"Content-Type":"application/json"}});
const success = () => new Response(JSON.stringify({choices:[{message:{content:"ok"}}]}),{status:200,headers:{"Content-Type":"application/json"}});
const sample=[m("system","Base"),m("user","Hi"),m("system","Middle")];

for (const error of ["System message must be at the beginning.","Conversation roles must alternate user/assistant/user/assistant/..."]) {
  test("fetch retries template error once and remembers the model: "+error, async () => {
    const model="test-"+error;
    const sent=[];
    const res=await RP.fetchNormalizedChat(async(b)=>{sent.push(b);return sent.length===1?failure(error):success();},{model,messages:sample});
    assert.equal(res.status,200);
    assert.equal(sent.length,2);
    assert.equal(sent[0].messages.at(-1).content,"Hi\n\n[OOC note: Middle]");
    assert.equal(sent[1].messages[0].content,"Base\n\nMiddle");
    assert.equal(RP.isStrictChatModel(model),true);
    await RP.fetchNormalizedChat(async(b)=>{sent.push(b);return success();},{model,messages:sample});
    assert.equal(sent[2].messages[0].content,"Base\n\nMiddle");
    assert.equal(RP.isStrictChatModel(model+"-other"),false);
  });
}

test("fetch does not loop on repeated template errors or retry unrelated errors", async () => {
  let calls=0;
  const again=await RP.fetchNormalizedChat(async()=>{calls++;return failure("System message must be at the beginning.");},{model:"repeat",messages:sample});
  assert.equal(again.status,500);
  assert.equal(calls,2);
  calls=0;
  const other=await RP.fetchNormalizedChat(async()=>{calls++;return failure("Out of memory");},{model:"unrelated",messages:sample});
  assert.equal(other.status,500);
  assert.equal(calls,1);
  assert.equal(RP.isStrictChatModel("unrelated"),false);
});
