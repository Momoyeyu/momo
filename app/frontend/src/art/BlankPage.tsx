import {EmptyState} from "@momoyeyu/momo-ui";
import type {ReactNode} from "react";
import "./blank-page.css";

type Page = "memory" | "search" | "mods" | "tools" | "archive" | "error";
const symbols: Record<Page, ReactNode> = {
  memory: <>
    <path d="m23 19 9 1v14l-4-3-5 2Z" stroke="none" fill="var(--ink-teal)"/>
    <path d="M40 28h16M24 39h31M24 47h23" strokeDasharray="8 3 15 2"/>
  </>,
  search: <>
    <circle cx="36" cy="34" r="11"/>
    <path d="m44 42 10 10M28 35l12-1M32 29h7"/>
  </>,
  mods: <path d="M28 31h7a5 5 0 1 1 9 0h6v7a5 5 0 1 0 0 9v5H28v-7a5 5 0 1 0 0-9Z"/>,
  tools: <>
    <path d="M24 31h9v-5h7v15h-7v-5h-9M40 31h6m-6 5h6m5-9v14h6m-20 4q10 11 15 0"/>
    <circle cx="23" cy="33.5" r="2"/>
  </>,
  archive: <>
    <path d="M23 27h33v19l-33 1ZM30 45l2-5h15l3 5M31 34h16"/>
    <circle cx="31" cy="34" r="3.5"/><circle cx="47" cy="34" r="3.5"/>
  </>,
  error: <path d="M21 36q6-8 13-2m9 5q8 6 14-3M36 27l1-5m4 6 4-4m-8 19-2 5m7-4 3 5"/>,
};

/** Marks printed on the same stack of two loose leaves. No additional controls
 * are hidden in the artwork, and every state has its own text alternative. */
export default function BlankPage({kind, title, children, action}: {
  kind: Page; title: string; children?: ReactNode; action?: ReactNode;
}) {
  return <EmptyState className="blank-page" data-page={kind}>
    <svg aria-hidden="true" viewBox="0 0 90 76" fill="none" strokeLinecap="round" strokeLinejoin="round">
      <path d="m23 13 45-2 8 52-48 4Z" fill="var(--ink-teal)" transform="rotate(10 44 40)"/>
      <path d="m21 14 45-2 6 50-47 3Z" fill="var(--ink-mint)" transform="rotate(6 44 40)"/>
      <g transform="rotate(-7 42 37)">
        <path d="M15 14 54 13l11 11-1 36-49 1Z" fill="var(--ink-paper)"/>
        <path d="M54 13v12l11-1Z" fill="var(--ink-yellow)"/>
        <path d="M21 18v39" stroke="var(--ink-umber)" opacity=".55" strokeDasharray="1 4" strokeWidth="2.5"/>
        <g stroke="var(--ink-umber)" strokeWidth="2.1" transform="translate(2 1)">{symbols[kind]}</g>
      </g>
      <g stroke="var(--ink-yellow)" strokeWidth="2"><path d="m69 10 3-5m1 9 6-3m-5 8h7"/></g>
    </svg>
    <div className="blank-copy muted" role={kind === "error" ? "alert" : "status"}>
      <strong>{title}</strong>
      {children && <p>{children}</p>}
    </div>
    {action}
  </EmptyState>;
}
