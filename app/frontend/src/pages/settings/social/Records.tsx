import {useEffect, useState, type ReactNode} from 'react';
import {useT} from '../../../i18n';
import {deliveryKey} from '../../../lib/socialDisplay';

type RecordRow = {commandId: string; status: string; createdAt?: string; at?: string};

/** An account's ledger is read only while visible. Remount on slot changes. */
export default function Records<T extends RecordRow>({read, label, detail}: {
  read: (signal: AbortSignal) => Promise<T[]>;
  label: (item:T) => string;
  detail: (item:T) => ReactNode;
}) {
  const t = useT();
  const [rows,setRows] = useState<T[]>();
  const [failed,setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const {signal} = controller;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        if (document.hidden) return;
        const result = await read(signal);
        if (signal.aborted) return;
        if (!Array.isArray(result)) throw Error('Invalid ledger');
        setRows(result);
        setFailed(false);
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        if (!signal.aborted) timer = setTimeout(poll,2500);
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [read]);
  return <>
    <div className="social-record-heading"><h3>{t('social.operationRecords')}</h3></div>
    {failed ? <p role="alert" className="social-error">{t('social.recordsError')}</p>
      : !rows ? <p role="status" className="muted">{t('social.loading')}</p>
      : !rows.length ? <p className="social-empty-records">{t('social.noRecords')}</p>
      : rows.map(record => <article className="social-record" key={record.commandId}>
          <div className="social-record-top">
            <strong>{label(record)}</strong><span>{t(deliveryKey(record.status))}</span>
          </div>
          <code>{record.commandId}</code>
          {(record.createdAt || record.at) && <time>{record.createdAt || record.at}</time>}
          {detail(record)}
        </article>)}
  </>;
}
