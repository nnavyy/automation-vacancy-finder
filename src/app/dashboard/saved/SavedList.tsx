"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { Bookmark, BookmarkMinus, Check, ChevronLeft, ChevronRight, ExternalLink, Flag, Undo2, X } from "lucide-react";
import { useLanguage } from "@/lib/i18n";
import styles from "./SavedList.module.css";

export type SavedRole = {
  id: string; title: string; company: string | null; area: string | null; url: string | null;
  from: number | null; to: number | null; currency: string; date: number;
  score: number | null; flags: number; recommendation: string | null;
};

type Props = { items: SavedRole[]; total: number; page: number; pages: number };
type Notice = { message: string; receipt?: string; ids?: string[]; error?: boolean };

function salary(v: SavedRole, ru: boolean) {
  const locale = ru ? "ru-RU" : "en-US";
  const from = v.from?.toLocaleString(locale);
  const to = v.to?.toLocaleString(locale);
  if (!from && !to) return null;
  const range = from && to ? `${from}–${to}` : from ? `${ru ? "от" : "from"} ${from}` : `${ru ? "до" : "up to"} ${to}`;
  return `${range} ${v.currency}`;
}

export default function SavedList({ items, total, page, pages }: Props) {
  const { language } = useLanguage();
  const ru = language === "ru";
  const router = useRouter();
  const [selected, setSelected] = useState<string[]>([]);
  const [local, setLocal] = useState<{ source: SavedRole[]; hidden: string[] } | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const busy = saving || refreshing;
  const hidden = local?.source === items ? local.hidden : [];
  const visible = items.filter(item => !hidden.includes(item.id));
  const checked = visible.filter(item => selected.includes(item.id)).map(item => item.id);
  const count = checked.length;
  const all = !!count && count === visible.length;
  const shownTotal = total - (items.length - visible.length);

  // Reconcile changes made in Telegram when returning to the web app.
  useEffect(() => {
    if (busy) return;
    const refresh = () => router.refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [busy, router]);

  function select(id: string) {
    setSelected(prev => prev.includes(id) ? prev.filter(key => key !== id) : [...prev, id]);
  }

  async function change(action: "remove" | "undo", ids: string[] = []) {
    if (busy) return;
    const removing = action === "remove";
    setSaving(true);
    const reversing = notice?.ids ?? [];
    const next = removing ? [...hidden, ...ids] : hidden.filter(id => !reversing.includes(id));
    setLocal({ source: items, hidden: next });
    try {
      const response = await fetch("/api/vacancies/saved", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(removing ? { action, ids } : { action, receipt: notice?.receipt }),
      });
      if (!response.ok) throw new Error("Saved update failed");
      const result: { ids: string[]; receipt: string | null } = await response.json();
      const n = result.ids.length;
      const changed = ru ? `${removing ? "Убрано" : "Восстановлено"} ${n}` : `${n} ${removing ? "removed" : "restored"}`;
      setNotice({
        message: n ? changed : (ru ? "Список уже изменился" : "Saved list already changed"),
        receipt: result.receipt ?? undefined,
        ids: result.ids,
      });
      setSelected([]);
      // A complete single page already contains everything needed to undo in order.
      // Re-fetch only to fill page gaps or reconcile rows changed elsewhere.
      if (pages > 1 || n !== (removing ? ids : reversing).length ||
          (!removing && reversing.some(id => !hidden.includes(id)))) {
        startRefresh(() => router.refresh());
      }
    } catch {
      setLocal(local);
      setNotice({
        error: true, message: ru ? "Не удалось обновить список. Повторите попытку." : "Could not update Saved. Try again.",
        receipt: notice?.receipt, ids: notice?.ids,
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className={styles.saved} onKeyDown={event => {
      if (event.key === "Escape") setSelected([]);
    }}>
      <header className={styles.header}>
        <h1>{ru ? "Сохранённые вакансии" : "Saved vacancies"}</h1>
        <span aria-live="polite">{shownTotal}</span>
      </header>

      {!!visible.length && (
        <div className={styles.toolbar}>
          <label className={styles.selectAll}>
            <input type="checkbox" checked={all} disabled={busy}
              ref={node => { if (node) node.indeterminate = !!count && !all; }}
              onChange={() => setSelected(all ? [] : visible.map(v => v.id))} />
            {count ? (ru ? `Выбрано ${count}` : `${count} selected`)
              : pages > 1 ? (ru ? "Выбрать страницу" : "Select this page") : (ru ? "Выбрать все" : "Select all")}
          </label>
          {count > 0 && (
            <div className={styles.controls}>
              <button className={styles.cancel} onClick={() => setSelected([])} disabled={busy}>
                {ru ? "Отмена" : "Cancel"}
              </button>
              <button className={styles.removeMany} onClick={() => change("remove", checked)} disabled={busy}>
                <BookmarkMinus size={16} />{ru ? "Убрать" : "Remove"} ({count})
              </button>
            </div>
          )}
        </div>
      )}

      <div aria-busy={busy} className={styles.list}>
        {visible.map(v => {
          const marked = checked.includes(v.id);
          const pay = salary(v, ru);
          const href = `/dashboard/vacancies/${v.id}`;
          const score = v.score === null ? null : Math.max(0, Math.min(100, v.score));
          const rec = v.recommendation?.toLowerCase();
          const recommendation = ru && rec ? ({ apply: "Отклик", maybe: "Возможно", skip: "Пропуск" } as Record<string, string>)[rec] ?? rec : rec;
          return (
            <article key={v.id} className={styles.row} data-selected={marked}>
              <label className={styles.check}>
                <input type="checkbox" checked={marked} disabled={busy}
                  aria-label={`${ru ? "Выбрать" : "Select"} ${v.title}`} onChange={() => select(v.id)} />
              </label>
              <div className={styles.body}>
                <h2>{count > 0
                  ? <button className={styles.pickTitle} disabled={busy} aria-pressed={marked} onClick={() => select(v.id)}>{v.title}</button>
                  : <Link href={href}>{v.title}</Link>}</h2>
                <div className={styles.meta}>
                  {v.company && <strong>{v.company}</strong>}
                  {v.area && <span>{v.area}</span>}
                  {pay && <span className={styles.salary}>{pay}</span>}
                  <time dateTime={new Date(v.date).toISOString()}>
                    {new Date(v.date).toLocaleDateString(ru ? "ru-RU" : "en-US", {
                      day: "numeric", month: "short", year: "numeric", timeZone: "UTC",
                    })}
                  </time>
                  {v.flags > 0 && <span className={styles.flags}><Flag size={13} /> {v.flags}</span>}
                </div>
              </div>
              <div className={styles.match} data-level={score === null ? "" : score >= 75 ? "high" : score >= 50 ? "mid" : "low"}>
                {score !== null && <strong>{score}<small>/100</small></strong>}
                {recommendation && <span>{recommendation}</span>}
              </div>
              <div className={styles.actions}>
                {v.url && <a href={v.url} target="_blank" rel="noopener noreferrer"
                  aria-label={`${ru ? "Открыть на HH" : "Open on HH"} · ${v.title}`}>
                  HH <ExternalLink size={14} />
                </a>}
                {!count && <button disabled={busy} onClick={() => change("remove", [v.id])}
                  aria-label={`${ru ? "Убрать из сохранённых" : "Remove from Saved"} · ${v.title}`}>
                  <BookmarkMinus size={17} />{ru ? "Убрать" : "Remove"}
                </button>}
              </div>
            </article>
          );
        })}
        {!visible.length && <div className={styles.empty}>
          <Bookmark size={24} />
          <h2>{ru ? "Нет сохранённых вакансий" : "No saved vacancies"}</h2>
          <Link href="/dashboard/vacancies">{ru ? "Смотреть вакансии" : "Browse vacancies"}</Link>
        </div>}
      </div>

      {pages > 1 && (
        <nav className={styles.pagination} aria-label={ru ? "Страницы" : "Saved pages"}>
          <Link aria-disabled={page <= 1 || busy} tabIndex={page <= 1 || busy ? -1 : 0}
            onClick={() => setSelected([])} href={`/dashboard/saved?page=${Math.max(1, page - 1)}`}>
            <ChevronLeft size={16} />{ru ? "Назад" : "Previous"}
          </Link>
          <span>{page} / {pages}</span>
          <Link aria-disabled={page >= pages || busy} tabIndex={page >= pages || busy ? -1 : 0}
            onClick={() => setSelected([])} href={`/dashboard/saved?page=${Math.min(pages, page + 1)}`}>
            {ru ? "Далее" : "Next"}<ChevronRight size={16} />
          </Link>
        </nav>
      )}

      {(notice || busy) && (
        <div className={styles.toast} role={notice?.error ? "alert" : "status"}>
          {!busy && !notice?.error && <Check size={17} />}
          <span>{busy ? (ru ? "Обновляем список…" : "Updating Saved…") : notice?.message}</span>
          {!busy && notice?.receipt && <button onClick={() => change("undo")}>
            <Undo2 size={15} />{ru ? "Вернуть" : "Undo"}
          </button>}
          {!busy && <button onClick={() => setNotice(null)} aria-label={ru ? "Закрыть" : "Dismiss"}><X size={16} /></button>}
        </div>
      )}
    </section>
  );
}
