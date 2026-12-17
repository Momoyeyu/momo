import { useT } from "../i18n";
import Button from "./Button";
import "../styles/controls.css";

export default function Pager({
  page,
  pages,
  onChange,
}: {
  page: number;
  pages: number;
  onChange: (page: number) => void;
}) {
  const t = useT();
  return (
    <span className="list-pager">
      <Button
        className="pager-btn"
        aria-label={t("common.prevPage")}
        disabled={page <= 0}
        onClick={() => onChange(page - 1)}
      >
        ‹
      </Button>
      <span className="pager-text">
        {t("common.pageOf", { cur: String(page + 1), total: String(pages) })}
      </span>
      <Button
        className="pager-btn"
        aria-label={t("common.nextPage")}
        disabled={page >= pages - 1}
        onClick={() => onChange(page + 1)}
      >
        ›
      </Button>
    </span>
  );
}
