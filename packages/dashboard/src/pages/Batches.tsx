import { useEffect, useState } from "react";
import { useLang } from "../i18n";
import { api, type BatchJob } from "../api";
import { Tabs } from "../components/Tabs";

const GW_KEY = "llmswitch_gateway_key";

function useGatewayKey() {
  const [key, setKey] = useState(() => {
    try {
      return localStorage.getItem(GW_KEY) ?? "";
    } catch {
      return "";
    }
  });
  const save = (v: string) => {
    setKey(v);
    try {
      if (v) localStorage.setItem(GW_KEY, v);
      else localStorage.removeItem(GW_KEY);
    } catch { /* ignore */ }
  };
  return { key, save };
}

interface GwFile {
  id: string;
  filename?: string;
  purpose?: string;
  bytes?: number;
  created_at?: number;
}

function Files() {
  const { t } = useLang();
  const { key, save } = useGatewayKey();
  const [files, setFiles] = useState<GwFile[]>([]);
  const [supported, setSupported] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState("");
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [purpose, setPurpose] = useState("batch");

  const load = async () => {
    if (!key) return;
    setError("");
    try {
      const res = await fetch("/v1/files", { headers: { authorization: `Bearer ${key}` } });
      const j = (await res.json()) as { data?: GwFile[]; supported?: boolean; error?: { message?: string } };
      if (!res.ok) throw new Error(j.error?.message ?? `HTTP ${res.status}`);
      setFiles(j.data ?? []);
      setSupported(j.supported !== false);
    } catch (e) {
      setError(String(e));
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const createKeyForMe = async () => {
    setKeyBusy(true);
    setKeyError("");
    try {
      const rec = await api.createKey("batches-files");
      if (rec?.key) save(rec.key);
      else setKeyError("Key creation returned no key — create one on the API Keys page instead.");
    } catch (e) {
      setKeyError(e instanceof Error ? e.message : String(e));
    }
    setKeyBusy(false);
  };

  const upload = async () => {
    if (!key || !uploadFile) return;
    setBusy(true);
    setError("");
    try {
      const form = new FormData();
      form.set("file", uploadFile);
      form.set("purpose", purpose);
      const res = await fetch("/v1/files", { method: "POST", headers: { authorization: `Bearer ${key}` }, body: form });
      const j = (await res.json()) as { error?: { message?: string } };
      if (!res.ok) throw new Error(j.error?.message ?? `HTTP ${res.status}`);
      setUploadFile(null);
      await load();
    } catch (e) {
      setError(String(e));
    }
    setBusy(false);
  };

  const remove = async (id: string) => {
    if (!confirm(`Delete file ${id}?`)) return;
    setBusy(true);
    try {
      const res = await fetch(`/v1/files/${encodeURIComponent(id)}`, { method: "DELETE", headers: { authorization: `Bearer ${key}` } });
      if (!res.ok) {
        const j = (await res.json()) as { error?: { message?: string } };
        throw new Error(j.error?.message ?? `HTTP ${res.status}`);
      }
      await load();
    } catch (e) {
      setError(String(e));
    }
    setBusy(false);
  };

  return (
    <div>
      {!key && (
        <div className="mb-4 rounded-xl border border-zinc-800 bg-zinc-900 p-4">
          <p className="mb-3 text-sm text-zinc-400">Files use a gateway API key (stored locally, never sent to /api).</p>
          <button
            onClick={createKeyForMe}
            disabled={keyBusy}
            className="rounded-lg bg-emerald-700 px-3 py-1.5 text-sm font-medium hover:bg-emerald-600 disabled:opacity-50"
          >
            {keyBusy ? t("common.working") : "✨ Create a gateway key for me"}
          </button>
          {keyError && <p className="mt-2 text-xs text-red-400">{keyError}</p>}
        </div>
      )}
      {key && (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <input type="file" onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)} className="text-sm text-zinc-300" />
            <select value={purpose} onChange={(e) => setPurpose(e.target.value)} className="rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-sm">
              <option value="batch">batch</option>
              <option value="fine-tune">fine-tune</option>
              <option value="assistants">assistants</option>
            </select>
            <button
              onClick={upload}
              disabled={busy || !uploadFile}
              className="rounded-lg bg-sky-600 px-3 py-1.5 text-sm font-medium hover:bg-sky-500 disabled:opacity-50"
            >
              {busy ? t("common.working") : "Upload"}
            </button>
            <button
              onClick={load}
              className="ml-auto rounded-lg border border-zinc-700 px-3 py-1.5 text-sm hover:bg-zinc-800"
            >{t("common.refresh")}</button>
          </div>
          {error && <p className="mb-4 text-red-400">{error}</p>}
          <div className="overflow-hidden rounded-xl border border-zinc-800">
            <table className="w-full text-sm">
              <thead className="bg-zinc-900 text-left text-zinc-400">
                <tr>
                  <th className="p-3">File</th>
                  <th className="p-3">Purpose</th>
                  <th className="p-3">Size</th>
                  <th className="p-3">Created</th>
                  <th className="p-3"></th>
                </tr>
              </thead>
              <tbody>
                {files.map((f) => (
                  <tr key={f.id} className="border-t border-zinc-800">
                    <td className="p-3 font-mono text-xs">{f.filename ?? f.id}</td>
                    <td className="p-3 text-zinc-400">{f.purpose ?? "—"}</td>
                    <td className="p-3 text-zinc-400">{typeof f.bytes === "number" ? `${(f.bytes / 1024).toFixed(1)} KB` : "—"}</td>
                    <td className="p-3 text-zinc-400">{f.created_at ? new Date(f.created_at * 1000).toLocaleString() : "—"}</td>
                    <td className="p-3 text-right">
                      <button
                        onClick={() => remove(f.id)}
                        disabled={busy}
                        className="rounded-lg border border-red-800 px-2 py-1 text-xs text-red-300 hover:bg-red-900 disabled:opacity-50"
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
                {files.length === 0 && !error && (
                  <tr>
                    <td colSpan={5} className="p-6 text-center text-zinc-500">
                      {supported
                        ? "No files yet — upload one above (used as batch input)."
                        : "No connected provider supports the Files API yet — it is an OpenAI feature. Connect OpenAI to upload and list files."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

function Jobs() {
  const { t } = useLang();
  const [jobs, setJobs] = useState<BatchJob[]>([]);
  const [supported, setSupported] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");

  const load = () => {
    api.batches()
      .then((r) => {
        setJobs(r.data ?? []);
        setSupported(r.supported !== false);
      })
      .catch((e) => setError(String(e)));
  };
  useEffect(load, []);

  const cancel = async (id: string) => {
    if (!confirm(t("common.confirmCancelBatch", { id }))) return;
    setBusy(id);
    try {
      await api.cancelBatch(id);
      load();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy("");
    }
  };

  return (
    <div>
      <div className="mb-4 flex justify-end">
        <button
          onClick={load}
          className="rounded-lg border border-zinc-700 px-3 py-1.5 text-sm hover:bg-zinc-800"
        >{t("common.refresh")}</button>
      </div>
      {error && <p className="mb-4 text-red-400">{error}</p>}
      <div className="overflow-hidden rounded-xl border border-zinc-800">
        <table className="w-full text-sm">
          <thead className="bg-zinc-900 text-left text-zinc-400">
            <tr>
              <th className="p-3">{t("common.batchId")}</th>
              <th className="p-3">{t("common.status")}</th>
              <th className="p-3">{t("common.endpoint")}</th>
              <th className="p-3">{t("common.created")}</th>
              <th className="p-3"></th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((j) => (
              <tr key={j.id} className="border-t border-zinc-800">
                <td className="p-3 font-mono text-xs">{j.id}</td>
                <td className="p-3">
                  <span
                    className={`rounded px-2 py-0.5 text-xs ${
                      j.status === "completed"
                        ? "bg-emerald-900 text-emerald-300"
                        : j.status === "failed" || j.status === "cancelled"
                          ? "bg-red-900 text-red-300"
                          : "bg-amber-900 text-amber-300"
                    }`}
                  >
                    {j.status ?? "?"}
                  </span>
                </td>
                <td className="p-3 text-zinc-400">{j.endpoint ?? "—"}</td>
                <td className="p-3 text-zinc-400">
                  {j.created_at ? new Date(j.created_at * 1000).toLocaleString() : "—"}
                </td>
                <td className="p-3 text-right">
                  {j.status !== "completed" && j.status !== "cancelled" && (
                    <button
                      onClick={() => cancel(j.id)}
                      disabled={busy === j.id}
                      className="rounded-lg border border-red-800 px-2 py-1 text-xs text-red-300 hover:bg-red-900 disabled:opacity-50"
                    >
                      {busy === j.id ? "…" : "Cancel"}
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {jobs.length === 0 && !error && (
              <tr>
                <td colSpan={5} className="p-6 text-center text-zinc-500">
                  {supported
                    ? "No batch jobs yet."
                    : "No connected provider supports the Batches API yet — it is an OpenAI feature. Connect OpenAI to create and list batch jobs."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="mt-4 text-xs text-zinc-500">{t("batches.lists_batches_via_the_first_connected_op")}</p>
    </div>
  );
}

export default function Batches() {
  const { t } = useLang();
  const [tab, setTab] = useState("jobs");
  return (
    <div>
      <h1 className="mb-6 text-2xl font-bold">{t("nav.batches")}</h1>
      <Tabs
        active={tab}
        onChange={setTab}
        tabs={[
          { id: "jobs", label: "Jobs" },
          { id: "files", label: "Files" },
        ]}
      />
      {tab === "jobs" && <Jobs />}
      {tab === "files" && <Files />}
    </div>
  );
}
