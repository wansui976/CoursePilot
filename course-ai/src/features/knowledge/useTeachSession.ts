import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ipc } from "@/lib/ipc";
import type { FeynmanTopic, TeachPlan, TeachTurn } from "@/lib/types";

/**
 * 讲给同学听的一场：对话、底稿（要点和想错处，不给用户看）、没发出去的草稿都在这儿。
 * 放在对话框那一层，切到「自己讲」再切回来还在；关掉对话框就没了。
 */
export function useTeachSession(topic: FeynmanTopic) {
  const [plan, setPlan] = useState<TeachPlan | null>(null);
  const [turns, setTurns] = useState<TeachTurn[]>([]);
  const [closed, setClosed] = useState(false);
  const [draft, setDraft] = useState("");
  const { mutate, reset: resetReply, ...reply } = useMutation({
    mutationFn: (ask: { turns: TeachTurn[]; restate: boolean }) =>
      ipc.feynman.teachTurn(topic, plan, ask.turns, ask.restate),
    onSuccess: (next) => {
      setPlan(next.plan);
      setTurns((current) => [...current, next.turn]);
      setClosed(next.closed);
    },
  });
  const said = turns.filter((turn) => turn.who === "student").length;
  /** 到现在为止的对话，连同写了没发出去的那段：点「复述一遍」「讲完了」时不能把它落下。 */
  const withDraft = (): TeachTurn[] => (draft.trim() ? [...turns, { who: "me", text: draft.trim() }] : turns);
  const ask = (next: TeachTurn[], restate: boolean) => {
    setTurns(next);
    setDraft("");
    mutate({ turns: next, restate });
  };
  const mine = turns.some((turn) => turn.who === "me");
  return {
    turns,
    closed,
    draft,
    setDraft,
    withDraft,
    pending: reply.isPending,
    error: reply.isError ? reply.error : null,
    started: turns.length > 0 || reply.isPending || reply.isError,
    /** 关掉会丢东西：讲过一段，或者写了还没发。 */
    dirty: mine || Boolean(draft.trim()),
    /** 同学听你讲过、回过话，才有得判。 */
    canFinish: said >= 2 && mine && !reply.isPending,
    /** 有它还没复述过的话。 */
    canRestate:
      !closed &&
      !reply.isPending &&
      (Boolean(draft.trim()) || (mine && turns[turns.length - 1]?.kind !== "restate")),
    start: () => ask([], false),
    say: () => ask(withDraft(), false),
    restate: () => ask(withDraft(), true),
    retry: () => reply.variables && mutate(reply.variables),
    reset: () => {
      setPlan(null);
      setTurns([]);
      setClosed(false);
      setDraft("");
      resetReply();
    },
  };
}

export type TeachSession = ReturnType<typeof useTeachSession>;
