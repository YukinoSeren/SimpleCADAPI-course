import {useEffect, useRef, useState} from "react";
import {call} from "@/lib/ai-preview";
import {boardChangedKey, notifyBoardChange} from "@/lib/ai-session";
import type {Board, Edit} from "@/lib/ai-board";

export function useLocalBoard(head:unknown, frozen:boolean) {
  const [board, setBoard] = useState<Board>();
  const [active, select] = useState<string|null>(null);
  const [drafts, setDrafts] = useState<Record<string,string>>({});
  const draft = (id:string, text:string) => setDrafts(old => ({...old,[id]:text}));
  const [problem, setProblem] = useState("");
  const [pending, setPending] = useState(false);
  const [changed, setChanged] = useState(false);
  const busy = useRef(false);
  const peer = useRef(0);
  const readSeq = useRef(0);

  async function sync() {
    // Loading the list is read-only; it cannot dispatch or revive a job.
    const seq = ++readSeq.current;
    const start = peer.current;
    try {
      const value:Board = await call("board");
      if (seq !== readSeq.current) return;
      setBoard(value);
      setProblem("");
      if(start === peer.current) setChanged(false);
      return value;
    } catch (e) {
      if (seq === readSeq.current) setProblem(e instanceof Error ? e.message : "无法读取本机清单。");
    }
  }
  useEffect(() => {
    if (!head) return;
    void sync();
    function onStorage(e:StorageEvent) {
      if (e.key !== boardChangedKey) return;
      peer.current++;
      setChanged(true);
    }
    window.addEventListener("storage", onStorage);
    return () => {
      readSeq.current++;
      window.removeEventListener("storage", onStorage);
    };
  }, [head]);

  const locked = pending || frozen || changed || !!problem || !board;
  async function edit(action:Edit, activeRequest?:()=>boolean): Promise<boolean> {
    if (locked || !board || !head || busy.current) return false;
    busy.current = true;
    setPending(true);
    const seq = ++readSeq.current;
    try {
      const value:Board = await call("board/edit", {head, revision:board.revision, action}, activeRequest);
      notifyBoardChange();
      if(seq !== readSeq.current) return false;
      setBoard(value);
      if(action.op === "add" || action.op === "addMany") {
        const added = value.items.find(t => !board.items.some(old => old.id === t.id));
        select(added?.id ?? null);
      } else if(action.op === "remove" && action.id === active) {
        select(null);
      }
      return true;
    } catch (e) {
      if(seq === readSeq.current) {
        // A dropped reply may follow a completed edit. Never retry a mutation automatically.
        await sync();
        throw e;
      }
      return false;
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  return {board, active, select, sync, edit, pending, changed, problem, locked, drafts, draft};
}
