// A visit's or task's team by its own slots (DEC-026). The server sends it as
// `teamView` / the team object (services/teamDisplay.ts): the type name and
// slot names frozen at booking, members with names, lead first.
import { User, UserCheck, Users } from 'lucide-react';

export interface TeamMemberView { id: number; name: string }
export interface TeamSlotView {
  slotKey: string;
  label: string;
  slotFunction: 'lead' | 'field' | 'caller';
  members: TeamMemberView[];
}
export interface TeamViewData {
  typeKey?: string;
  typeName: string | null;
  slots: TeamSlotView[];
  lead: TeamMemberView | null;
}

/** The typed view when the server sent one with members; null for older shapes. */
export function typedTeam(team: any): TeamViewData | null {
  return Array.isArray(team?.slots) && team.slots.length > 0 ? (team as TeamViewData) : null;
}

/** The slots that go on the visit (callers stay with the team). */
export function travellingSlots(team: TeamViewData): TeamSlotView[] {
  return team.slots.filter(slot => slot.slotFunction !== 'caller');
}

const names = (slot: TeamSlotView) => slot.members.map(m => m.name).join('، ');

/** «السوبر: أحمد · الفني: سامر» — for one-line places. */
export function teamSlotsLabel(team: TeamViewData): string {
  return travellingSlots(team).map(slot => `${slot.label}: ${names(slot)}`).join(' · ') || '—';
}

/** «فريق أحمد» from the lead. */
export function teamLeadLabel(team: TeamViewData): string | null {
  return team.lead?.name ? `فريق ${team.lead.name}` : null;
}

/** Card of a team: its type name, then each travelling slot with its own name. */
export function TeamSlotsCard({ team, label, muted }: { team: TeamViewData; label: string; muted?: boolean }) {
  const slots = travellingSlots(team);
  return (
    <div className={`rounded-xl border p-4 ${muted ? 'bg-slate-50 border-slate-200' : 'bg-indigo-50/40 border-indigo-200'}`}>
      <div className="flex items-center justify-between gap-2 mb-3">
        <p className={`text-xs font-bold ${muted ? 'text-slate-500' : 'text-indigo-700'}`}>{label}</p>
        {team.typeName && (
          <span className={`inline-flex items-center gap-1 text-xs font-bold px-2 py-0.5 rounded-full ${muted ? 'bg-slate-200 text-slate-500' : 'bg-white text-indigo-600 border border-indigo-200'}`}>
            <Users className="w-3 h-3" />
            {team.typeName}
          </span>
        )}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
        {slots.map(slot => {
          const Icon = slot.slotFunction === 'lead' ? UserCheck : User;
          return (
            <div key={slot.slotKey} className="flex items-center gap-2 min-w-0">
              <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${muted ? 'bg-slate-200' : 'bg-white'}`}>
                <Icon className={`w-4 h-4 ${muted ? 'text-slate-400' : 'text-indigo-500'}`} />
              </div>
              <div className="min-w-0">
                <p className="text-xs text-slate-400 truncate">{slot.label}</p>
                <p className="text-xs font-semibold text-slate-700 truncate" title={names(slot)}>{names(slot)}</p>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
