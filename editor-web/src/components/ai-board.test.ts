import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { bindReview, type Board, type Batch, type Task } from "@/lib/ai-board";
import type { AiPick } from "@/lib/ai-contract";
import type { Controls, Pair, Side } from "@/lib/ai-preview";
import { AiBoard } from "./AiBoard";
import { ReviewPanel, type Review } from "./AiReview";

const html = '<img src="//outside" onerror="run()">';
const hole = {entryMm:[3,4,8], depthMm:7, diameterMm:4, definitionId:"座体", wallToken:"a"};
const request = (id:string):Task => ({
  id, revision:3, pick:{} as AiPick, target:hole, original:"扩大一点",
  messages:[{role:"user",text:"仅对话"+id}, {role:"assistant",text:html}],
  choices:[{id:"proposal"+id, label:"假设 +1 mm"}],
  intent:{requestText:"仅此孔",diameterMm:5},after:[],stale:false,
});
const operation = {id:"a",ids:["a","b"]};
const change = {...operation, before:hole, after:{...hole,diameterMm:5}, memberKey:"H2"};
const board = (partial=false):Board => ({
  items:partial?[request("a"),request("b"),request("c")]:[request("a"),request("b")],
  revision:12,archives:[],
  graph:{operations:[operation],included:["a","b"], excluded:partial?["c"]:[], partial,
    cycles:[], edges:[{kind:"equivalent",from:"a",to:"b",reason:"合并"}]},
});
const result = (partial=false):Batch => ({
  revision:12, included:["a","b"], excluded:partial?["c"]:[], partial, items:[change],
});

function tasks(data:Board, active:string|null) {
  return renderToStaticMarkup(createElement(AiBoard, {board:data, active, locked:false,
    drafts:{a:"未发甲",b:"未发乙"}, draft:()=>{}, select:()=>{}, edit:async()=>true, submit:()=>{}}));
}

function review(partial:boolean, side:Side|null, changed=false) {
  const value = {
    batch:bindReview(board(partial), result(partial)), measured:42.125, patch:html, path:"part.py",
    warnings:["待核实配合"],proof:{revision:"r".repeat(64), reportDigest:"1".repeat(64)},
  } as Review;
  return renderToStaticMarkup(createElement(ReviewPanel, {value, side, changed, controls:{} as Controls,
    pair:{} as Pair, onSaving:()=>{}, onRecovery:async()=>{}, fail:()=>{}}));
}

describe("A13 · task threads and candidate screens", () => {
  it("only opens the requested conversation, suggestions and unsent text", () => {
    const a=tasks(board(),"a"), b=tasks(board(),"b");
    expect(a).toContain("仅对话a");
    expect(a).toContain("proposala");
    expect(a).toContain("未发甲");
    expect(a).not.toContain("未发乙");
    expect(a).not.toContain("仅对话b");
    expect(a).not.toContain("proposalb");
    expect(b).toContain("仅对话b");
    expect(b).toContain("未发乙");
    expect(a).toContain("&lt;img");
    expect(a).not.toContain("<img");
    expect(a).not.toContain("data-ai-apply");
    expect(tasks(board(),null)).not.toContain("data-ai-messages");
  });
  it("explains cycles, displays blockers, preserves disabled submission", () => {
    const data=board();
    Object.assign(data.graph,{included:[],excluded:["a","b"],operations:[],cycles:[["a","b","a"]]});
    const page=tasks(data,"b");
    expect(page).toContain("#01 → #02 → #01");
    expect(page).toContain("待处理 #01、#02");
    expect(page).toMatch(/<button[^>]*data-ai-batch[^>]*disabled/);
  });
  it("partial B always excludes confirmation, including after A/B switching", () => {
    for(const side of ["A","B",null] as const) {
      const page=review(true,side);
      expect(page).toContain("未处理");
      expect(page).toContain("#03");
      expect(page).not.toContain("data-ai-apply");
      expect(page).not.toContain("<img");
    }
  });
  it("final B requires an explicit, current, separate confirmation", () => {
    expect(review(false,"A")).toMatch(/data-ai-apply[^>]*disabled/);
    expect(review(false,null)).toMatch(/data-ai-apply[^>]*disabled/);
    expect(review(false,"B",true)).not.toContain("data-ai-apply");
    const page=review(false,"B");
    expect(page).toContain("确认应用整个批次");
    expect(page).not.toMatch(/data-ai-apply[^>]*disabled/);
    expect(page.match(/data-ai-batch-delta/g)).toHaveLength(1);
    expect(page).toContain("#01、#02");
    expect(page).toContain("待核实配合");
  });
  it("shows archived measured results without guessing a current target", () => {
    const data=board();
    data.items=[];
    data.archives.push({versionId:"V3", items:[request("a")], results:{
      a:{operation:"a",memberKey:"H2",before:hole,after:{...hole, diameterMm:5.001}}}});
    const page=tasks(data,null);
    expect(page).toContain("data-ai-archive");
    expect(page).toContain("V3");
    expect(page).toContain("5.001");
    expect(page).not.toContain("data-ai-repick");
    expect(page).not.toContain("data-ai-batch");
    data.archives[0].results={};
    const missing=tasks(data,null);
    expect(missing).toContain("归档结果未核实");
    expect(missing).not.toContain("data-ai-archived-delta");
  });
  it("uses the last unresolved message for a collapsed row, never the obsolete original", () => {
    const data=board();
    const t=data.items[0];
    t.intent=null;
    t.messages.push({role:"user",text:"这里太薄了"});
    expect(tasks(data,null)).toContain("待澄清 · 这里太薄了");
  });
});

describe("A13 · frozen revision and report checks", () => {
  it("permits a merged operation only when all task sources match", () => {
    expect(bindReview(board(),result()).tasks).toHaveLength(2);
    expect(bindReview(board(true),result(true)).partial).toBe(true);
  });
  it.each([
    ["revision", {...result(), revision:13}],
    ["missing source", {...result(), items:[{...change, ids:["a"]}]}],
    ["repeated source", {...result(), included:["a","a"]}],
    ["false complete", {...result(true), partial:false}],
    ["false partial", {...result(),partial:true}],
    ["wrong axis", {...result(),items:[{...change, after:{...change.after,entryMm:[0,4,8]}}]}],
    ["wrong diameter", {...result(),items:[{...change, after:{...change.after,diameterMm:6}}]}],
    ["wrong depth", {...result(),items:[{...change, after:{...change.after,depthMm:8}}]}],
    ["swapped group leader", {...result(),items:[{...change, id:"b"}]}],
    ["unknown operation", {...result(),items:[{...change, id:"x"}]}],
  ] as const)("rejects %s before displaying B", (_name,batch) => {
    expect(() => bindReview(board(),batch as Batch)).toThrow();
  });
  it("rejects a stale member and cannot promote a partial review", () => {
    const data=board();
    data.items[1].stale=true;
    expect(()=>bindReview(data,result())).toThrow();
    expect(()=>bindReview(board(true),result())).toThrow();
  });
});
