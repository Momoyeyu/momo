import {useLayoutEffect, useRef} from 'react';
import Pager from '../../../ui/Pager';

/** Reaching either end disables the triggering button. Keep keyboard users
 * on the other arrow instead of moving them out of this list. */
export default function ScopePager({label, page, pages, onChange}: {
  label:string; page:number; pages:number; onChange:(index:number)=>void;
}) {
  const nav = useRef<HTMLElement>(null);
  const restore = useRef(false);
  useLayoutEffect(() => {
    if (!restore.current) return;
    restore.current = false;
    nav.current?.querySelector<HTMLButtonElement>('button:enabled')?.focus();
  },[page]);
  if (pages < 2) return null;
  return <nav ref={nav} className="qq-scope-pager" aria-label={label}>
    <Pager page={page} pages={pages} onChange={next => {
      restore.current = (next === 0 || next === pages-1)
        && !!nav.current?.querySelector('button:focus-visible');
      onChange(next);
    }}/>
  </nav>;
}
