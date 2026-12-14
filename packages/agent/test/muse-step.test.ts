import { test, expect } from "bun:test";
import { createMuseAdapter } from "../src/adapters/muse";
import { driveMuseQuestionDecision } from "../src/adapters/muse/muse-decisions";
import { TerminalQuestions } from "../src/session/terminal-questions";
import { DecisionManager } from "../src/session/decisions";
import { BlockEngine } from "../src/session/block-engine";

const questions = ["格式", "内容", "整理"].map((id,i) => ({id, header:id, question:`请选择${id}`, multiSelect:i===1, options:[{label:"甲"},{label:"乙"}]}));
const first = "请选择格式\n> 1. 甲\n2. 乙\n1 of 3\nEnter to select · Esc to\ninterrupt";
const second = "请选择内容\n> 1. [ ] 甲\n2. [ ] 乙\n4. Submit answer\n2 of 3\nEsc to interrupt";
const third = "请选择整理\n> 1. 甲\n2. 乙\n3 of 3\nEsc to interrupt";
const review = "Review answers before submit · Enter to edit or submit\n格式: 甲\n内容: 甲\n整理: 甲\n> Submit answers\nInterrupt turn";
function setup() {
  const engine = new BlockEngine({cwd:'.'});
  const dm = new DecisionManager({engine,cwd:'.'});
  const keys:string[]=[];
  let view=first, tick=0;
  const session = new TerminalQuestions(dm,engine,{...createMuseAdapter(),driveLocalDecision:(d,a,c)=>driveMuseQuestionDecision(d,a,c,async ms=>{tick+=ms; if(tick>=420 && view===first && keys.length) view=second;})},()=>({
    getApplicationCursorKeys:()=>false,getScreenText:async()=>view,writePty:key=>{keys.push(key);if(view===third)view=review;else if(key==='\r' && view.includes('[x]'))view=third;},
  }));
  session.open('p',{kind:'question',toolName:'request_user_input',title:'Muse',inputPreview:'',questions,viaTerminal:true});
  const current=()=>dm.pendingDecisions()[0]!;
  function answer() {
    const {decisionId,questions:qs}=current();
    expect(qs).toHaveLength(1);
    expect(dm.respond(decisionId,{action:'answer',answers:{[qs![0]!.id!]:['甲']}}).ok).toBe(true);
    return session.waitFor(decisionId)!;
  }
  return {session,dm,current,keys,answer,set:(s:string)=>{view=s;},dispose:()=>{session.reset();engine.dispose();}};
}

test('混合三题：换页延迟、超时只重试当前题、已勾选不反选、复核后等日志',async()=>{
  const t=setup();
  try {
    const old=t.current().decisionId;
    expect((await t.answer()).ok).toBe(true);
    expect(t.keys).toEqual(['\r']);
    expect(t.current().title).toContain('2/3');
    expect(t.dm.respond(old,{action:'answer',answers:{格式:['甲']}}).ok).toBe(false);
    const failure=await t.answer();
    expect(failure.message).toContain('第 2/3 题');
    expect(t.keys).toEqual(['\r',' ']);
    t.set('请选择内容\n1. [x] 甲\n2. [ ] 乙\n> 4. Submit answer\n2 of 3\nEsc to interrupt');
    expect((await t.answer()).ok).toBe(true);
    expect(t.current().title).toContain('3/3');
    const final=t.answer();await Bun.sleep(5);
    expect(t.keys).toEqual(['\r',' ','\r','\r','\r']);
    expect(t.dm.pendingCount).toBe(1);
    t.session.settle({promptId:'p',outcome:'answered',answers:[{id:'格式',selected_label:'甲'},{id:'内容',selected_labels:['甲']},{id:'整理',selected_label:'甲'}]});
    expect((await final).ok).toBe(true);
    expect(t.dm.pendingCount).toBe(0);
  }finally{t.dispose();}
});

test('电脑抢答取消远端驱动，旧卡失效且没有多余按键',async()=>{
  const t=setup();
  try {
    const old=t.current().decisionId;
    const result=t.answer();t.session.noteManualInput('\r',first);t.session.observePage(()=>second);
    expect((await result).ok).toBe(false);expect(t.dm.isLocalOpen(old)).toBe(false);
    expect(t.current().title).toContain('2/3');expect(t.keys).toEqual([]);
  }finally{t.dispose();}
});
