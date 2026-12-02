import { useCallback, useEffect, useState } from 'react';
import { CalendarClock, Loader2, MessageSquarePlus } from 'lucide-react';
import { supabase } from '../../supabase';

interface PartnerContactHistoryProps {
  partnerId: string;
}

interface PartnerContact {
  id: string;
  contact_method: 'phone' | 'whatsapp' | 'visit' | 'email' | 'other';
  contacted_at: string;
  contacted_by: string;
  notes: string;
  next_follow_up_at: string | null;
}

const CONTACT_METHODS = [
  { value: 'phone', label: 'Llamada' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'visit', label: 'Visita' },
  { value: 'email', label: 'Correo' },
  { value: 'other', label: 'Otro' },
] as const;

const formatDateTime = (value: string) => new Intl.DateTimeFormat('es-MX', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'America/Mexico_City',
}).format(new Date(value));

export const PartnerContactHistory = ({ partnerId }: PartnerContactHistoryProps) => {
  const [contacts, setContacts] = useState<PartnerContact[]>([]);
  const [method, setMethod] = useState<PartnerContact['contact_method']>('phone');
  const [notes, setNotes] = useState('');
  const [nextFollowUp, setNextFollowUp] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadContacts = useCallback(async () => {
    if (!supabase) return;
    setLoading(true);
    setError(null);
    const { data, error: queryError } = await supabase
      .from('commercial_partner_contacts')
      .select('id, contact_method, contacted_at, contacted_by, notes, next_follow_up_at')
      .eq('partner_id', partnerId)
      .order('contacted_at', { ascending: false });
    if (queryError) setError(queryError.message);
    else setContacts((data ?? []) as PartnerContact[]);
    setLoading(false);
  }, [partnerId]);

  useEffect(() => {
    void loadContacts();
  }, [loadContacts]);

  const saveContact = async () => {
    if (!supabase || !notes.trim()) return;
    setSaving(true);
    setError(null);
    const { error: rpcError } = await supabase.rpc('register_commercial_partner_contact', {
      p_partner_id: partnerId,
      p_contact_method: method,
      p_notes: notes.trim(),
      p_contacted_at: new Date().toISOString(),
      p_next_follow_up_at: nextFollowUp ? new Date(nextFollowUp).toISOString() : null,
    });
    if (rpcError) {
      setError(rpcError.message);
    } else {
      setNotes('');
      setNextFollowUp('');
      await loadContacts();
    }
    setSaving(false);
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-[#c49330] bg-[#fff8e6] p-4">
        <div className="mb-3 flex items-center gap-2 text-[#4a2c0a]">
          <MessageSquarePlus size={16} />
          <h3 className="text-sm font-semibold">Registrar contacto</h3>
        </div>
        <div className="space-y-3">
          <select
            value={method}
            onChange={event => setMethod(event.target.value as PartnerContact['contact_method'])}
            className="w-full rounded-lg border border-[#c49330] bg-white px-3 py-2 text-sm text-[#111111]"
          >
            {CONTACT_METHODS.map(option => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
          <textarea
            value={notes}
            onChange={event => setNotes(event.target.value)}
            rows={3}
            placeholder="Resultado del contacto y acuerdos con el socio"
            className="w-full rounded-lg border border-[#c49330] bg-white px-3 py-2 text-sm text-[#111111] placeholder:text-gray-500"
          />
          <div>
            <label className="mb-1 block text-xs font-medium text-[#374151]">Próximo seguimiento (opcional)</label>
            <input
              type="datetime-local"
              value={nextFollowUp}
              onChange={event => setNextFollowUp(event.target.value)}
              className="w-full rounded-lg border border-[#c49330] bg-white px-3 py-2 text-sm text-[#111111]"
            />
          </div>
          {error && <p className="text-xs text-red-700">{error}</p>}
          <button
            type="button"
            onClick={saveContact}
            disabled={saving || !notes.trim()}
            className="rounded-lg bg-[#2d1a00] px-4 py-2 text-sm font-semibold text-[#F6E7C1] disabled:opacity-50"
          >
            {saving ? 'Guardando…' : 'Guardar contacto'}
          </button>
        </div>
      </div>

      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[#4a2c0a]">Historial de atención</h3>
        {loading ? (
          <div className="flex justify-center py-6"><Loader2 className="animate-spin text-[#7a4a0a]" size={20} /></div>
        ) : contacts.length === 0 ? (
          <p className="rounded-xl border border-[#c49330] bg-[#fff8e6] p-4 text-sm text-[#6b7280]">Sin contactos registrados.</p>
        ) : contacts.map(contact => (
          <div key={contact.id} className="rounded-xl border border-[#c49330] bg-[#fff8e6] p-4">
            <div className="flex items-start justify-between gap-3">
              <p className="text-sm font-semibold text-[#111111]">
                {CONTACT_METHODS.find(option => option.value === contact.contact_method)?.label ?? contact.contact_method}
              </p>
              <p className="text-xs text-[#6b7280]">{formatDateTime(contact.contacted_at)}</p>
            </div>
            <p className="mt-2 whitespace-pre-wrap text-sm text-[#374151]">{contact.notes}</p>
            {contact.next_follow_up_at && (
              <p className="mt-2 flex items-center gap-1 text-xs text-[#7a4a0a]">
                <CalendarClock size={13} /> Seguimiento: {formatDateTime(contact.next_follow_up_at)}
              </p>
            )}
          </div>
        ))}
      </div>
    </div>
  );
};
