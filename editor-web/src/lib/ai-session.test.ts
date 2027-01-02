import { afterEach, expect, it, vi } from "vitest";

const memory = () => {
  const items=new Map<string,string>();
  return {
    getItem:(key:string) => items.get(key) ?? null,
    setItem:(key:string, value:string) => items.set(key,value),
    removeItem:(key:string) => items.delete(key),
    items,
  };
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("only reload resumes an unresolved request, never normal navigation", async () => {
  vi.resetModules();
  let type="navigate";
  const session=memory();
  vi.stubGlobal("sessionStorage",session);
  vi.stubGlobal("performance",{now:performance.now.bind(performance), getEntriesByType:()=>[{type}]});
  const first=await import("./ai-session");
  const key="a".repeat(32);
  first.rememberRequest(key);
  expect([...session.items.values()].map(s=>JSON.parse(s))).toEqual([{pageId:first.pageId,key}]);
  vi.resetModules();
  const copied=await import("./ai-session");
  expect(copied.pageId).not.toBe(first.pageId);
  expect(copied.pendingRequest).toBeUndefined();
  type="reload";
  vi.resetModules();
  const refresh=await import("./ai-session");
  expect(refresh.pageId).toBe(first.pageId);
  expect(refresh.pendingRequest).toBe(key);
  refresh.forgetRequest();
  vi.resetModules();
  const settled=await import("./ai-session");
  expect(settled.pageId).not.toBe(first.pageId);
  expect(settled.pendingRequest).toBeUndefined();
});

it("a corrupt key cannot resume a task", async () => {
  vi.resetModules();
  vi.stubGlobal("performance",{now:performance.now.bind(performance), getEntriesByType:()=>[{type:"reload"}]});
  vi.stubGlobal("sessionStorage",{getItem:()=>JSON.stringify({pageId:"a".repeat(32),key:"../bad"})});
  const session=await import("./ai-session");
  expect(session.pendingRequest).toBeUndefined();
  expect(session.pageId).not.toBe("a".repeat(32));
});

it("only board routes and explicit submissions carry board permission; all job and review operations remain page-owned", async () => {
  vi.stubGlobal("navigator",{});
  vi.stubGlobal("localStorage",memory());
  const fetch=vi.fn(async () => ({ok:true,json:async()=>({})}));
  vi.stubGlobal("fetch",fetch);
  const {call,pageId}=await import("./ai-preview");
  for(const path of ["board","board/edit","batches/submit","submit","jobs/test","previews/test/apply","requests/cancel"]) {
    await call(path,path==="board"?undefined:{});
  }
  const headers=fetch.mock.calls.map((args:unknown[]) => (args[1] as any).headers);
  const board=headers[0]["X-Sca-Board"];
  expect(board).toMatch(/^[0-9a-f]{32}$/);
  expect(board).not.toBe(pageId);
  for(const [i,h] of headers.entries()) {
    expect(h["X-Sca-Page"]).toBe(pageId);
    expect(h["X-Sca-Board"]).toBe(i < 4 ? board : undefined);
  }
});

it("storage denial blocks a board request locally without changing the existing editor", async () => {
  vi.stubGlobal("navigator",{});
  vi.stubGlobal("localStorage",{getItem(){throw Error("denied")}});
  const fetch=vi.fn(async () => ({ok:true,json:async()=>({})}));
  vi.stubGlobal("fetch",fetch);
  const {call}=await import("./ai-preview");
  await expect(call("board")).rejects.toThrow("本地存储不可用");
  expect(fetch).not.toHaveBeenCalled();
  await call("capabilities");
  expect(fetch).toHaveBeenCalledTimes(1);
});
