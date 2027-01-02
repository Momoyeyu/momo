import Pager from '../../../ui/Pager';

export default function ScopePager({label, page, pages, onChange}: {
  label:string; page:number; pages:number; onChange:(index:number)=>void;
}) {
  if (pages < 2) return null;
  return <nav className="qq-scope-pager" aria-label={label}>
    <Pager page={page} pages={pages} onChange={onChange}/>
  </nav>;
}
