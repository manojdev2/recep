"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Page, PageBody } from "@/components/app/page";
import { ToolHeader } from "@/components/app/tool-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";

const COLUMNS = "Name,Phone,Make,Model,Year,Registration,Last service date,Work done";
const EXAMPLE = `${COLUMNS}\nPriya Shah,+919876543210,Honda,City,2019,GJ01AB1234,2026-08-02,Full service`;

function Drivers({ agentId }: { agentId: string }) {
  const qc = useQueryClient();
  const key = ["drivers", agentId];
  const drivers = useQuery({ queryKey: key, queryFn: () => api.service.drivers(agentId) });
  const [name, setName] = useState("");
  const add = useMutation({
    mutationFn: () => api.service.saveDriver({ agentId, name }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: key });
      setName("");
    },
    onError: (e: Error) => toast.error(e.message),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.service.removeDriver(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
    onError: (e: Error) => toast.error(e.message),
  });
  return (
    <div className="grid gap-3">
      {drivers.data?.length ? (
        <ul className="grid gap-2">
          {drivers.data.map((d) => (
            <li className="flex items-center justify-between gap-2 rounded-xl bg-raised px-4 py-2 text-sm" key={d.id}>
              <span className="min-w-0 truncate">{d.name}</span>
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={remove.isPending} onClick={() => remove.mutate(d.id)}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted">No drivers yet. Pickups stay unassigned until you add one.</p>
      )}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          add.mutate();
        }}
      >
        <Input placeholder="Driver's name" aria-label="Driver's name" value={name} onChange={(e) => setName(e.target.value)} />
        <Button type="submit" variant="secondary" disabled={!name.trim() || add.isPending}>
          Add
        </Button>
      </form>
    </div>
  );
}

export default function VehicleServicePage() {
  const agents = useQuery({ queryKey: ["agents"], queryFn: () => api.agents.list() });
  const [chosen, setChosen] = useState<string | null>(null);
  const agentId = chosen ?? agents.data?.[0]?.id ?? "";
  const [text, setText] = useState("");
  const file = useRef<HTMLInputElement>(null);
  const qc = useQueryClient();

  const run = useMutation({
    mutationFn: (csv: string) => api.service.importVehicles({ text: csv }),
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: ["contacts"] });
      setText("");
      toast.success(`${r.vehicles} vehicle${r.vehicles === 1 ? "" : "s"} and ${r.records} service record${r.records === 1 ? "" : "s"} imported`);
      const problems = [
        r.missingCountryCode ? `${r.missingCountryCode} row(s) had no country code on the phone number` : "",
        r.skipped ? `${r.skipped} row(s) had no usable phone number or vehicle` : "",
        r.badDates ? `${r.badDates} service date(s) weren't past dates written like 2026-08-02` : "",
      ].filter(Boolean);
      if (problems.length) toast.error(`Not imported: ${problems.join("; ")}.`, { duration: 10000 });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Page>
      <ToolHeader title="Vehicle service" description="Who collects vehicles, and what your receptionist knows about them." />
      <PageBody className="p-4 sm:p-6">
        <div className="grid max-w-3xl gap-6 lg:grid-cols-2">
          <section className="grid content-start gap-3 rounded-2xl bg-bg p-5 shadow-[var(--shadow-border)]">
            <div>
              <p className="text-sm font-medium">Drivers</p>
              <p className="mt-1 text-sm text-muted">Each pickup goes to the next driver in turn who is free. Each branch has its own receptionist and its own drivers.</p>
            </div>
            {agents.data?.length ? (
              <>
                <label className="grid gap-1.5">
                  <Label>Receptionist</Label>
                  <Select value={agentId} onValueChange={setChosen}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {agents.data.map((a) => (
                        <SelectItem value={a.id} key={a.id}>
                          {a.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                <Drivers agentId={agentId} key={agentId} />
              </>
            ) : (
              <p className="text-sm text-muted">
                <Link href="/app/new" className="font-medium hover:underline">
                  Create a receptionist
                </Link>{" "}
                first, then turn on its Service pickup tool.
              </p>
            )}
          </section>
          <section className="grid content-start gap-3 rounded-2xl bg-bg p-5 shadow-[var(--shadow-border)]">
            <div>
              <p className="text-sm font-medium">Import vehicles</p>
              <p className="mt-1 text-sm text-muted">Bring in a spreadsheet saved as CSV. New phone numbers become contacts, and importing the same file twice adds nothing new.</p>
            </div>
            <p className="rounded-xl bg-raised p-3 font-mono text-xs break-words text-muted">{COLUMNS}</p>
            <Textarea className="min-h-28 font-mono text-xs" aria-label="Vehicle rows" placeholder={EXAMPLE} value={text} onChange={(e) => setText(e.target.value)} />
            <div className="flex flex-wrap gap-2">
              <Button disabled={!text.trim() || run.isPending} onClick={() => run.mutate(text)}>
                {run.isPending ? "Importing…" : "Import"}
              </Button>
              <Button variant="secondary" onClick={() => file.current?.click()}>
                Upload CSV
              </Button>
              <input
                ref={file}
                type="file"
                accept=".csv,.tsv,.txt,text/csv"
                className="hidden"
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  if (f) run.mutate(await f.text());
                  e.target.value = "";
                }}
              />
            </div>
          </section>
        </div>
      </PageBody>
    </Page>
  );
}
