"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api } from "@/lib/api";

const BLANK = { make: "", model: "", year: "", registration: "" };

/** A contact's vehicles and service history. These are what the receptionist knows on a call. */
export function VehicleEditor({ contactId }: { contactId: string }) {
  const qc = useQueryClient();
  const key = ["service-customer", contactId];
  const customer = useQuery({ queryKey: key, queryFn: () => api.service.customer(contactId) });
  const [draft, setDraft] = useState(BLANK);
  const [record, setRecord] = useState<Record<string, { date: string; work: string }>>({});
  const refresh = () => qc.invalidateQueries({ queryKey: key });
  const onError = (e: Error) => toast.error(e.message);

  const addVehicle = useMutation({
    mutationFn: () => api.service.saveVehicle({ contactId, ...draft }),
    onSuccess: async () => {
      await refresh();
      setDraft(BLANK);
    },
    onError,
  });
  const removeVehicle = useMutation({ mutationFn: (id: string) => api.service.removeVehicle(id), onSuccess: refresh, onError });
  const addRecord = useMutation({
    mutationFn: (vehicleId: string) => api.service.saveRecord({ vehicleId, date: record[vehicleId]?.date ?? "", work: record[vehicleId]?.work ?? "" }),
    onSuccess: async (_, vehicleId) => {
      await refresh();
      setRecord({ ...record, [vehicleId]: { date: "", work: "" } });
    },
    onError,
  });
  const removeRecord = useMutation({ mutationFn: (id: string) => api.service.removeRecord(id), onSuccess: refresh, onError });

  return (
    <div className="grid gap-3 border-t border-border pt-3">
      <div>
        <p className="text-sm font-medium">Vehicles & service history</p>
        <p className="text-xs text-muted">Your receptionist uses these to welcome this customer back.</p>
      </div>
      {(customer.data ?? []).map(({ vehicle, records }) => (
        <div className="grid gap-2 rounded-xl bg-raised p-3" key={vehicle.id}>
          <div className="flex items-center justify-between gap-2">
            <p className="min-w-0 truncate text-sm font-medium">
              {[vehicle.year, vehicle.make, vehicle.model].filter(Boolean).join(" ")}
              {vehicle.registration ? <span className="ml-1.5 font-mono text-xs font-normal text-muted">{vehicle.registration}</span> : null}
            </p>
            <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => removeVehicle.mutate(vehicle.id)}>
              Remove
            </Button>
          </div>
          {records.map((r) => (
            <div className="flex items-center justify-between gap-2 text-xs text-muted" key={r.id}>
              <span className="min-w-0 truncate">
                <span className="tabular-nums">{r.date}</span>
                {r.work ? ` · ${r.work}` : ""}
              </span>
              <button type="button" aria-label={`Remove service on ${r.date}`} className="grid size-7 shrink-0 place-items-center rounded-lg hover:bg-bg" onClick={() => removeRecord.mutate(r.id)}>
                <X className="size-3.5" />
              </button>
            </div>
          ))}
          <div className="grid grid-cols-[9.5rem_minmax(0,1fr)_auto] gap-2">
            <Input
              type="date"
              aria-label="Service date"
              value={record[vehicle.id]?.date ?? ""}
              onChange={(e) => setRecord({ ...record, [vehicle.id]: { date: e.target.value, work: record[vehicle.id]?.work ?? "" } })}
            />
            <Input
              placeholder="Work done"
              aria-label="Work done"
              value={record[vehicle.id]?.work ?? ""}
              onChange={(e) => setRecord({ ...record, [vehicle.id]: { date: record[vehicle.id]?.date ?? "", work: e.target.value } })}
            />
            <Button type="button" variant="secondary" disabled={!record[vehicle.id]?.date || addRecord.isPending} onClick={() => addRecord.mutate(vehicle.id)}>
              Add
            </Button>
          </div>
        </div>
      ))}
      <div className="grid gap-2">
        <div className="grid grid-cols-2 gap-2">
          <label className="grid gap-1.5">
            <Label>Make</Label>
            <Input value={draft.make} onChange={(e) => setDraft({ ...draft, make: e.target.value })} />
          </label>
          <label className="grid gap-1.5">
            <Label>Model</Label>
            <Input value={draft.model} onChange={(e) => setDraft({ ...draft, model: e.target.value })} />
          </label>
          <label className="grid gap-1.5">
            <Label>Year</Label>
            <Input inputMode="numeric" value={draft.year} onChange={(e) => setDraft({ ...draft, year: e.target.value })} />
          </label>
          <label className="grid gap-1.5">
            <Label>Registration</Label>
            <Input value={draft.registration} onChange={(e) => setDraft({ ...draft, registration: e.target.value })} />
          </label>
        </div>
        <Button type="button" variant="secondary" disabled={(!draft.make.trim() && !draft.model.trim()) || addVehicle.isPending} onClick={() => addVehicle.mutate()}>
          Add vehicle
        </Button>
      </div>
    </div>
  );
}
