import {Pagination, type PaginationProps} from "@momoyeyu/momo-ui";
import {ambient} from "../audio/ambient";
import {useT} from "../i18n";
import "../styles/controls.css";

const classes = {root: "list-pager", button: "pager-btn", status: "pager-text"};

export default function Pager({page, pages, onChange}: Pick<PaginationProps, "page" | "pages" | "onChange">) {
  const t = useT();
  return <Pagination page={page} pages={pages} classes={classes}
    previousLabel={t("common.prevPage")} nextLabel={t("common.nextPage")}
    format={(current, total)=>t("common.pageOf", {cur:String(current), total:String(total)})}
    onChange={index=>{onChange(index); ambient.sound("tap");}}/>;
}
