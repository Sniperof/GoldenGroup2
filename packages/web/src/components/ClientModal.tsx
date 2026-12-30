import { branchMembership, worksInBranch } from '../lib/worksInBranch';
import { alertDialog, confirmDialog } from '../lib/dialogs';
import { isBlankRichText } from '@golden-crm/shared';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X, User, Phone, MapPin, Share2, Save, Plus, Trash2, MessageCircle, MapPinned, CheckCircle, AlertCircle, ClipboardList, Lock, ChevronDown } from './ui/icons';
import type { Candidate, Client, GeoUnit, ContactEntry, ContactType, ContactStatus, ReferralType, ReferralOriginChannel } from '../lib/types';
import ReactQuill from 'react-quill';
import 'react-quill/dist/quill.snow.css';
import MapPicker from './MapPicker';
import GeoSmartSearch from './GeoSmartSearch';
import type { GeoSelection } from './GeoSmartSearch';
import Select from './ui/Select';
import Modal from './ui/Modal';
import Checkbox from './ui/Checkbox';
import DateField from './ui/DateField';
import { useCandidateStore } from '../hooks/useCandidateStore';
import { api } from '../lib/api';
import { useAuthStore } from '../hooks/useAuthStore';
import { useBranchContextStore } from '../hooks/useBranchContextStore';
import { findEmployeeByNumber, formatEmployeeMediatorLabel, MediatorEmployee, resolveEmployeeMediatorReference, toMediatorEmployee } from '../lib/employeeMediatorLookup';
import {
    CONTACT_STATUS_CONFIG,
    CONTACT_TYPE_CONFIG,
    SYRIAN_MOBILE_HINT,
    getContactValidationMessage,
    isInvalidContactNumber,
    normalizeContactNumberInput,
} from '../lib/contactRules';

interface ClientModalProps {
    isOpen: boolean;
    onClose: () => void;
    onSave: (client: Client) => void | Promise<void>;
    initialData: Client | null;
    geoUnits: GeoUnit[];
    lockedPhone?: string;
    /** When true, all pre-filled fields from the candidate are locked — only empty fields can be filled */
    fromCandidate?: boolean;
}

type Tab = 'identity' | 'contact' | 'location' | 'referral' | 'contract' | 'additional';

interface BranchOption {
    id: number;
    name: string;
}

interface HrUserOption {
    id: number;
    name: string;
    branchId?: number | null;
    branchIds?: number[];
    role_display_name?: string | null;
}

const tabsDef: { id: Tab; label: string; icon: any }[] = [
    { id: 'identity',    label: 'الهوية',         icon: User          },
    { id: 'contact',     label: 'التواصل',         icon: Phone         },
    { id: 'contract',    label: 'بيانات العقد',    icon: ClipboardList },
    { id: 'location',    label: 'العنوان',         icon: MapPin        },
    { id: 'referral',    label: 'الوسيط',          icon: Share2        },
    { id: 'additional',  label: 'معلومات إضافية',  icon: Plus          },
];

const contactTypeConfig = CONTACT_TYPE_CONFIG;
const contactStatusConfig = CONTACT_STATUS_CONFIG;

const makeId = () => Math.random().toString(36).slice(2, 10);

const emptyContact = (isPrimary = false): ContactEntry => ({
    id: makeId(), type: 'mobile', number: '', areaCode: '', label: '',
    hasWhatsApp: false, isPrimary, status: 'active',
});

const normalizeOriginChannel = (value?: string | null): ReferralOriginChannel => {
    if (value === 'PhoneCall' || value === 'SocialMedia' || value === 'Campaign' || value === 'Acquaintance') {
        return value;
    }
    if (value === 'App') return 'SocialMedia';
    return 'Acquaintance';
};

export default function ClientModal({ isOpen, onClose, onSave, initialData, geoUnits, lockedPhone, fromCandidate }: ClientModalProps) {
    const isEditMode = Boolean(initialData?.id);
    const [activeTab, setActiveTab] = useState<Tab>('identity');
    const [formData, setFormData] = useState<Partial<Client>>({});
    const authUser = useAuthStore(state => state.user);
    const getPermissionScope = useAuthStore(state => state.getPermissionScope);
    const { branchId: contextBranchId } = useBranchContextStore();
    const createClientScope = getPermissionScope('clients.create');
    const assignmentManageScope = getPermissionScope('clients.assignment.manage');
    const userBranchId = Number.isInteger(Number(authUser?.branchId)) && Number(authUser?.branchId) > 0
        ? Number(authUser?.branchId)
        : null;
    const isCreateBranchLocked =
        !isEditMode &&
        authUser?.isSuperAdmin !== true &&
        createClientScope !== 'GLOBAL';
    const canUseBranchContext =
        authUser?.isSuperAdmin === true ||
        createClientScope === 'GLOBAL';
    const fixedOperationalBranchId = !isEditMode
        ? ((canUseBranchContext ? contextBranchId : null) ?? (isCreateBranchLocked ? userBranchId : null))
        : null;
    const hasFixedBranchContext = fixedOperationalBranchId != null;
    // Branch is only selectable at creation; edits never move a client between
    // branches (transfer will be a dedicated operation — constitution BR-5).
    const canSelectOperationalBranch =
        !isEditMode &&
        (authUser?.isSuperAdmin === true || createClientScope === 'GLOBAL');
    const canChooseBranch = canSelectOperationalBranch && !hasFixedBranchContext;
    // The first owner is picked at creation only; afterwards ownership changes
    // through the «الملكية» tab of the client profile (migration 481).
    const canChooseAssignedOwner =
        !isEditMode && (
            authUser?.isSuperAdmin === true ||
            assignmentManageScope === 'GLOBAL' ||
            assignmentManageScope === 'BRANCH'
        );

    // Names this client referred. Fetched for this client only — the modal used to
    // read them out of a globally-loaded candidate array, so they simply vanished
    // whenever the records page had not been visited first.
    const [referredCandidates, setReferredCandidates] = useState<Candidate[]>([]);

    useEffect(() => {
        const cid = initialData?.id;
        if (!isOpen || !cid) { setReferredCandidates([]); return; }
        let active = true;
        api.candidates.listPaged({ referralEntityId: cid, referralType: 'Client', limit: 100 })
            .then(res => { if (active) setReferredCandidates(res.items as Candidate[]); })
            .catch(() => { if (active) setReferredCandidates([]); });
        return () => { active = false; };
    }, [isOpen, initialData?.id]);
    // Mediator search (server-side, debounced) — replaces filtering a fully loaded
    // clients array in the browser.
    const [mediatorQuery, setMediatorQuery] = useState('');
    const [mediatorLoading, setMediatorLoading] = useState(false);
    const [mediatorHasAny, setMediatorHasAny] = useState(true);
    // Referral references and the referrer itself: fetched per client, not filtered.
    const [referredClients, setReferredClients] = useState<Client[]>([]);
    const [referrerClientRow, setReferrerClientRow] = useState<Client | null>(null);
    // Phone duplicates: answered by POST /clients/smart-match, one number at a time.
    const [duplicateByNumber, setDuplicateByNumber] = useState<
        Map<string, { id: number; name: string; contactPrimary: boolean; restricted: boolean }>
    >(new Map());
    const [contracts, setContracts] = useState<Array<{ customerId: number }>>([]);
    const [employees, setEmployees] = useState<MediatorEmployee[]>([]);
    const [branches, setBranches] = useState<BranchOption[]>([]);
    const [hrUsers, setHrUsers] = useState<HrUserOption[]>([]);
    const [branchGeoUnits, setBranchGeoUnits] = useState<GeoUnit[]>(geoUnits);
    const [occupationOptions, setOccupationOptions] = useState<string[]>([]);
    const [waterSourceOptions, setWaterSourceOptions] = useState<string[]>([]);
    const [selectedBranchId, setSelectedBranchId] = useState<number | ''>('');
    const effectiveBranchId = selectedBranchId === '' ? fixedOperationalBranchId : selectedBranchId;
    const [assignmentUserIds, setAssignmentUserIds] = useState<number[]>([]);
    const [assignDropdownOpen, setAssignDropdownOpen] = useState(false);
    const assignDropdownRef = useRef<HTMLDivElement>(null);
    const saveInFlightRef = useRef(false);
    const [isSaving, setIsSaving] = useState(false);

    // Identity fields
    const [firstName, setFirstName] = useState('');
    const [nickname, setNickname] = useState('');
    const [lastName, setLastName] = useState('');
    const [fatherName, setFatherName] = useState('');

    // Contacts
    const [contacts, setContacts] = useState<ContactEntry[]>([emptyContact(true)]);

    // Geo — single smart search
    const [geoSelection, setGeoSelection] = useState<GeoSelection>({ govId: '', regionId: '', subId: '', neighborhoodId: '' });

    // Map
    const [mapPosition, setMapPosition] = useState<[number, number] | null>(null);

    // Mediator states
    const [referralType, setReferralType] = useState<ReferralType>('Personal');
    const [originChannel, setOriginChannel] = useState<ReferralOriginChannel>('Acquaintance');
    const [referralNameSnapshot, setReferralNameSnapshot] = useState('');
    const [employeeIdInput, setEmployeeIdInput] = useState('');
    const [employeeFound, setEmployeeFound] = useState<MediatorEmployee | null>(null);
    const [employeeSearchError, setEmployeeSearchError] = useState('');
    const [clientSearch, setClientSearch] = useState('');
    const [clientSuggestions, setClientSuggestions] = useState<Client[]>([]);
    const [selectedClientId, setSelectedClientId] = useState<number | null>(null);
    const [gender, setGender] = useState<'male' | 'female' | ''>('');
    const [nationalId, setNationalId] = useState('');
    const [birthDate, setBirthDate] = useState('');
    const [motherName, setMotherName] = useState('');
    const [nationalIdRegistry, setNationalIdRegistry] = useState('');
    const [nationalIdIssuedBy, setNationalIdIssuedBy] = useState('');
    const [nationalIdIssueDate, setNationalIdIssueDate] = useState('');
    const [nationalIdBox, setNationalIdBox] = useState('');
    const [referralNotes, setReferralNotes] = useState('');
    const [occupation, setOccupation] = useState('');
    const [spouseOccupation, setSpouseOccupation] = useState('');
    const [waterSource, setWaterSource] = useState('');
    const [dataQuality, setDataQuality] = useState<string>('');
    const [notes, setNotes] = useState('');
    // The editor rewrites plain text as HTML on opening: only typing counts as an edit.
    const notesEditedRef = useRef(false);
    const clientSearchRef = useRef<HTMLDivElement>(null);
    const currentUserDisplayName = authUser?.name?.trim() || '';

    useEffect(() => {
        function handleClickOutside(event: MouseEvent) {
            if (clientSearchRef.current && !clientSearchRef.current.contains(event.target as Node)) {
                setClientSuggestions([]);
            }
            if (assignDropdownRef.current && !assignDropdownRef.current.contains(event.target as Node)) {
                setAssignDropdownOpen(false);
            }
        }
        document.addEventListener("mousedown", handleClickOutside);
        return () => document.removeEventListener("mousedown", handleClickOutside);
    }, []);

    useEffect(() => {
        if (!isOpen) return;

        let active = true;

        // X3.4: every fetch is independent — a permission failure on one lookup
        // (e.g. contracts.view_list for a supervisor) must not blank out the others.
        //
        // They are also settled INDEPENDENTLY, not in one Promise.allSettled: the
        // branch list is a handful of rows and used to sit behind api.clients.list(),
        // which returns the whole clients table (~160k rows / 100MB+). The form's
        // required "الفرع التشغيلي" select therefore stayed empty for as long as that
        // payload took to arrive. Small lookups now paint as soon as they land, and
        // the heavy ones fill in advisory UI (duplicate hints) afterwards.
        const settle = <T,>(p: Promise<T>, apply: (value: T) => void) => {
            p.then(value => { if (active) apply(value); })
             .catch(() => { if (active) apply(undefined as unknown as T); });
        };

        if (canChooseBranch) {
            settle(api.branches.list(), rows =>
                setBranches((rows ?? []).map((b: any) => ({ id: b.id, name: b.name }))));
        } else {
            setBranches([]);
        }

        if (canChooseAssignedOwner) {
            settle(api.admin.hrUsers.assignable(), rows =>
                setHrUsers((rows ?? []).map((u: any) => ({
                    id: u.id,
                    name: u.name,
                    ...branchMembership(u),
                    role_display_name: u.role_display_name ?? null,
                }))));
        } else {
            setHrUsers([]);
        }

        settle(api.systemLists.list({ category: 'occupation', activeOnly: true }), rows =>
            setOccupationOptions((rows ?? []).map((item: any) => item.value)));
        settle(api.systemLists.list({ category: 'water_source', activeOnly: true }), rows =>
            setWaterSourceOptions((rows ?? []).map((item: any) => item.value)));
        settle(api.employees.list(), rows => setEmployees((rows ?? []).map(toMediatorEmployee)));
        settle(api.contracts.list(), rows => setContracts(rows ?? []));
        // No api.clients.list() here any more. It used to pull the entire clients
        // table (~160k rows / 100MB+) so the browser could do three things the
        // server does better: duplicate detection (POST /clients/smart-match),
        // one referrer lookup by id, and "who did this client refer"
        // (/clients/paged?referredByClientId=). Each is now its own scoped request.

        return () => {
            active = false;
        };
    }, [isOpen, canChooseAssignedOwner, canChooseBranch]);

    useEffect(() => {
        if (!isOpen) {
            setBranchGeoUnits(geoUnits);
            return;
        }

        if (effectiveBranchId == null) {
            setBranchGeoUnits([]);
            return;
        }

        let active = true;
        api.geoUnits.list(Number(effectiveBranchId))
            .then(rows => {
                if (active) setBranchGeoUnits(Array.isArray(rows) ? rows : []);
            })
            .catch(() => {
                if (active) setBranchGeoUnits([]);
            });

        return () => {
            active = false;
        };
    }, [isOpen, effectiveBranchId, geoUnits]);

    // Resetting the mediator name belongs to the user CHANGING the type, not to
    // the type merely holding a value. As an effect it also fired one render
    // after hydration and overwrote an inherited mediator — a suggested name
    // typed `Unknown` but carrying a real snapshot ("وائل الحسن") was silently
    // saved back as the literal 'مجهول'.
    const handleReferralTypeChange = (nextType: ReferralType) => {
        setReferralType(nextType);
        if (nextType === 'Personal') {
            setReferralNameSnapshot(currentUserDisplayName);
        } else if (nextType === 'Unknown') {
            setReferralNameSnapshot('مجهول');
        } else {
            setReferralNameSnapshot('');
        }
        if (nextType !== 'Employee') {
            setEmployeeIdInput('');
            setEmployeeFound(null);
            setEmployeeSearchError('');
        }
        if (nextType !== 'Client') {
            setClientSearch('');
            setSelectedClientId(null);
            setClientSuggestions([]);
        }
    };

    // Late-resolving lookups only: fill a name that is still blank, never
    // replace one that is already there.
    useEffect(() => {
        if (referralType === 'Employee' && employeeFound) {
            setReferralNameSnapshot(employeeFound.name);
        } else if (referralType === 'Personal' && !referralNameSnapshot && currentUserDisplayName) {
            setReferralNameSnapshot(currentUserDisplayName);
        }
    }, [referralType, employeeFound, currentUserDisplayName, referralNameSnapshot]);

    useEffect(() => {
        if (
            !isOpen
            || initialData?.referrerType !== 'Employee'
            || initialData.referralEntityId == null
        ) {
            return;
        }
        const mediator = employees.find(
            (employee) => employee.id === Number(initialData.referralEntityId),
        );
        if (!mediator) return;

        setEmployeeFound(mediator);
        setEmployeeIdInput(String(mediator.employeeNumber ?? ''));
        setEmployeeSearchError('');
        setReferralNameSnapshot(mediator.name);
    }, [
        employees,
        initialData?.referralEntityId,
        initialData?.referrerType,
        isOpen,
    ]);

    const handleEmployeeBlur = () => {
        if (!employeeIdInput.trim()) {
            setEmployeeFound(null);
            setEmployeeSearchError('');
            return;
        }
        const emp = findEmployeeByNumber(employees, employeeIdInput);
        if (emp) {
            setEmployeeFound(emp);
            setReferralNameSnapshot(emp.name);
            setEmployeeSearchError('');
        } else {
            setEmployeeFound(null);
            setReferralNameSnapshot('');
            setEmployeeSearchError('لم يتم العثور على الموظف');
        }
    };

    const getClientLifecycleStage = useCallback((client: Client) => {
        const serverStage = (client as any).lifecycleStage;
        if (serverStage === 'OP' || serverStage === 'FOP') return serverStage;
        if (contracts.some(contract => contract.customerId === client.id)) return 'OP';
        return 'Lead';
    }, [contracts]);

    // Mediator picker: the server searches (name / phone, scoped), the browser no
    // longer holds every client to filter one dropdown.
    const handleClientSearch = (text: string) => {
        setClientSearch(text);
        setMediatorQuery(text.trim());
    };

    const handleSelectClient = (client: Client) => {
        setClientSearch(client.name);
        setReferralNameSnapshot(client.name);
        setSelectedClientId(client.id);
        setClientSuggestions([]);
    };

    useEffect(() => {
        if (isOpen) {
            notesEditedRef.current = false;
            if (initialData) {
                setFormData(initialData);
                setSelectedBranchId(initialData.branchId ?? '');
                setAssignmentUserIds((initialData.assignments || []).map(a => a.userId));
                setFirstName(initialData.firstName || '');
                setNickname(initialData.nickname || '');
                setLastName(initialData.lastName || '');
                setFatherName(initialData.fatherName || '');
                if (initialData.contacts && initialData.contacts.length > 0) {
                    setContacts(initialData.contacts);
                } else {
                    setContacts([emptyContact(true)]);
                }
                if (initialData.gpsCoordinates) {
                    setMapPosition([initialData.gpsCoordinates.lat, initialData.gpsCoordinates.lng]);
                } else {
                    setMapPosition(null);
                }
                setReferralType((initialData.referrerType as ReferralType) || 'Personal');
                setOriginChannel(normalizeOriginChannel(initialData.sourceChannel as string | undefined));
                setReferralNameSnapshot(initialData.referrerName || '');
                setClientSearch(initialData.referrerType === 'Client' ? (initialData.referrerName || '') : '');
                // DEF-051: a draft may name the referring client as referrerId.
                setSelectedClientId(initialData.referrerType === 'Client'
                    ? (initialData.referralEntityId || (initialData as { referrerId?: number | null }).referrerId || null)
                    : null);
                setGender((initialData.gender as any) || '');
                setNationalId(initialData.nationalId || '');
                setBirthDate(initialData.birthDate ? initialData.birthDate.slice(0, 10) : '');
                setMotherName(initialData.motherName || '');
                setNationalIdRegistry(initialData.nationalIdRegistry || '');
                setNationalIdIssuedBy(initialData.nationalIdIssuedBy || '');
                setNationalIdIssueDate(initialData.nationalIdIssueDate ? initialData.nationalIdIssueDate.slice(0, 10) : '');
                setNationalIdBox(initialData.nationalIdBox || '');
                setReferralNotes(initialData.referralNotes || '');
                setOccupation(initialData.occupation || '');
                setSpouseOccupation(initialData.spouseOccupation || '');
                setWaterSource(initialData.waterSource || '');
                setDataQuality(initialData.dataQuality || '');
                setNotes(initialData.notes || '');
            } else {
                const initialBranchId = fixedOperationalBranchId ?? '';
                setFormData({
                    sourceChannel: 'Acquaintance',
                    referrerType: 'Other',
                    governorate: '1',
                    branchId: initialBranchId === '' ? undefined : initialBranchId,
                });
                setSelectedBranchId(initialBranchId);
                setAssignmentUserIds([]);
                setFirstName(''); setNickname(''); setLastName(''); setFatherName('');
                setContacts(lockedPhone
                    ? [{ ...emptyContact(true), number: lockedPhone, type: 'mobile' }]
                    : [emptyContact(true)]);
                setMapPosition(null);
                setReferralType('Personal');
                setOriginChannel('Acquaintance');
                setReferralNameSnapshot(currentUserDisplayName);
                setGender('');
                setNationalId('');
                setBirthDate('');
                setReferralNotes('');
                setOccupation('');
                setSpouseOccupation('');
                setWaterSource('');
                setDataQuality('');
                setNotes('');
                setEmployeeIdInput('');
                setClientSearch('');
                setSelectedClientId(null);
            }
            setActiveTab('identity');
            // Reconstruct geoSelection from any stored level. Candidates may carry only governorate/region.
            const storedNeighId = initialData?.neighborhood?.toString() || '';
            const storedUnit = storedNeighId ? geoUnits.find(u => u.id.toString() === storedNeighId) : null;
            const path: GeoUnit[] = [];
            let cursor = storedUnit;
            while (cursor) {
                path.unshift(cursor);
                cursor = cursor.parentId != null ? geoUnits.find(u => u.id === cursor!.parentId) || null : null;
            }
            setGeoSelection({
                govId: path[0]?.id?.toString() || initialData?.governorate?.toString() || '',
                regionId: path[1]?.id?.toString() || '',
                subId: path[2]?.id?.toString() || '',
                neighborhoodId: path[3]?.id?.toString() || '',
            });
        }
    }, [isOpen, initialData, geoUnits, canChooseBranch, fixedOperationalBranchId, currentUserDisplayName]);

    const updateForm = useCallback((key: string, value: any) => {
        setFormData(prev => ({ ...prev, [key]: value }));
    }, []);

    // -- Contact handlers --
    const updateContact = useCallback((id: string, field: keyof ContactEntry, value: any) => {
        setContacts(prev => prev.map(c => c.id === id ? { ...c, [field]: value } : c));
    }, []);

    const addContact = useCallback(() => setContacts(prev => [...prev, emptyContact()]), []);

    const removeContact = useCallback((id: string) => {
        setContacts(prev => {
            const updated = prev.filter(c => c.id !== id);
            if (updated.length > 0 && !updated.some(c => c.isPrimary)) updated[0].isPrimary = true;
            return updated.length === 0 ? [emptyContact(true)] : updated;
        });
    }, []);

    const setPrimary = useCallback((id: string) => {
        setContacts(prev => prev.map(c => ({ ...c, isPrimary: c.id === id })));
    }, []);

    // -- Geo --
    const handleGeoChange = useCallback((sel: GeoSelection) => {
        setGeoSelection(sel);
        updateForm('governorate', sel.govId);
        // Store the deepest selected level: حي (level 4) if available, otherwise ناحية (level 3)
        updateForm('neighborhood', sel.neighborhoodId || sel.subId || '');
    }, [updateForm]);

    useEffect(() => {
        if (!isOpen || effectiveBranchId == null) return;
        if (branchGeoUnits.length === 0) return;

        const deepestId = geoSelection.neighborhoodId || geoSelection.subId || geoSelection.regionId || geoSelection.govId;
        if (!deepestId) return;

        const selectedStillVisible = branchGeoUnits.some(unit => unit.id.toString() === deepestId);
        if (!selectedStillVisible) {
            handleGeoChange({ govId: '', regionId: '', subId: '', neighborhoodId: '' });
        }
    }, [isOpen, effectiveBranchId, branchGeoUnits, geoSelection, handleGeoChange]);

    const handleLocationSelect = useCallback((lat: number, lng: number) => {
        setMapPosition([lat, lng]);
        setFormData(prev => ({ ...prev, gpsCoordinates: { lat, lng } }));
    }, []);

    const broughtBy = useMemo(() => {
        if (!initialData) return null;
        if (initialData.referrerType === 'Client' && initialData.referralEntityId) {
            return referrerClientRow;
        }
        return null;
    }, [initialData, referrerClientRow]);

    const referralsList = useMemo(() => {
        if (!initialData || !initialData.id) return [];
        const cid = initialData.id;

        const clientRefs: any[] = [];
        referredClients.forEach(c => {
            const referrersToCheck = c.referrers && c.referrers.length > 0
                ? c.referrers
                : [{
                    referralEntityId: c.referralEntityId,
                    referrerType: c.referrerType,
                    referralSheetId: c.referralSheetId,
                    referralDate: c.referralDate
                }];

            referrersToCheck.forEach(r => {
                if (r.referralEntityId === cid && r.referrerType === 'Client') {
                    // avoid duplicates if somehow legacy and referrers array have the same entry
                    if (!clientRefs.some(ref => ref.id === c.id && ref.date === (r.referralDate || c.createdAt))) {
                        clientRefs.push({
                            id: c.id,
                            name: c.name,
                            status: c.isCandidate ? 'Candidate' : (c.candidateStatus || 'Client'),
                            method: r.referralSheetId ? `ورقة #${r.referralSheetId}` : 'مباشر',
                            date: r.referralDate || c.createdAt,
                            type: 'client' as const
                        });
                    }
                }
            });
        });

        const candRefs = referredCandidates
            .filter(c => c.referralEntityId === cid && c.referralType === 'Client')
            .map(c => ({
                id: c.id,
                name: `${c.firstName || ''} ${c.lastName || ''}`.trim() || c.nickname || '',
                status: c.status,
                method: c.referralSheetId ? `ورقة #${c.referralSheetId}` : 'مباشر',
                date: c.referralDate,
                type: 'candidate' as const
            }));

        const unconvertedCandRefs = candRefs.filter(cr => {
            const cand = referredCandidates.find(c => c.id === cr.id);
            return cand && !cand.convertedToLeadId;
        });

        return [...clientRefs, ...unconvertedCandRefs].sort((a, b) => new Date(b.date || '').getTime() - new Date(a.date || '').getTime());
    }, [initialData, referredClients, referredCandidates]);

    // -- Duplicate detection: map number → {id, name, isPrimary} of the OTHER client --
    // The duplicate verdict now comes from the server, one number at a time, so it
    // no longer depends on how many clients the caller's scope could load — a
    // number owned by another branch is still reported as taken (without leaking
    // whose it is), which the old in-browser map could never do.
    const duplicateMap = duplicateByNumber;

    // The client that referred this one — one row by id.
    useEffect(() => {
        const rid = initialData?.referralEntityId;
        if (!isOpen || !rid || initialData?.referrerType !== 'Client') { setReferrerClientRow(null); return; }
        let active = true;
        api.clients.get(rid)
            .then(row => { if (active) setReferrerClientRow(row as Client); })
            .catch(() => { if (active) setReferrerClientRow(null); });
        return () => { active = false; };
    }, [isOpen, initialData?.referralEntityId, initialData?.referrerType]);

    // The clients THIS client referred — asked for by id, not filtered out of the
    // whole table (the server matches both the flat columns and the referrers array).
    useEffect(() => {
        const cid = initialData?.id;
        if (!isOpen || !cid) { setReferredClients([]); return; }
        let active = true;
        api.clients.listPaged({ referredByClientId: cid, limit: 100 })
            .then(res => { if (active) setReferredClients(res.items as Client[]); })
            .catch(() => { if (active) setReferredClients([]); });
        return () => { active = false; };
    }, [isOpen, initialData?.id]);

    // Mediator dropdown: a scoped server search, debounced. An empty query still
    // returns a first page so the picker is not blank before typing.
    useEffect(() => {
        if (!isOpen || referralType !== 'Client') return;
        let active = true;
        setMediatorLoading(true);
        const timer = setTimeout(() => {
            api.clients.listPaged({ search: mediatorQuery || undefined, limit: mediatorQuery ? 10 : 20 })
                .then(res => {
                    if (!active) return;
                    const rows = (res.items as Client[]).filter(c => !c.isCandidate && c.id !== initialData?.id);
                    setClientSuggestions(rows);
                    if (!mediatorQuery) setMediatorHasAny(rows.length > 0);
                })
                .catch(() => { if (active) setClientSuggestions([]); })
                .finally(() => { if (active) setMediatorLoading(false); });
        }, 300);
        return () => { active = false; clearTimeout(timer); };
    }, [isOpen, referralType, mediatorQuery, initialData?.id]);

    const contactNumbersKey = contacts
        .map(c => (c.number || '').trim())
        .filter(n => /^09\d{8}$/.test(n))
        .join(',');

    useEffect(() => {
        if (!isOpen) return;
        const numbers = contactNumbersKey ? contactNumbersKey.split(',') : [];
        const pending = numbers.filter(n => !duplicateByNumber.has(n));
        if (pending.length === 0) return;

        let active = true;
        const timer = setTimeout(() => {
            Promise.allSettled(pending.map(number =>
                api.clients.smartMatch({ phone: number, branchId: effectiveBranchId ? Number(effectiveBranchId) : undefined })
                    .then(res => ({ number, res })),
            )).then(results => {
                if (!active) return;
                setDuplicateByNumber(prev => {
                    const next = new Map(prev);
                    for (const settled of results) {
                        if (settled.status !== 'fulfilled') continue;
                        const { number, res } = settled.value as any;
                        if (!res?.matched) continue;
                        // Editing an existing client: its own number is not a duplicate.
                        if (res.visible && initialData?.id && res.client?.id === initialData.id) continue;
                        next.set(number, res.visible
                            ? {
                                id: res.client.id,
                                name: res.client.name,
                                contactPrimary: String(res.client.phone ?? '').replace(/\D/g, '').endsWith(number.replace(/\D/g, '')),
                                restricted: false,
                            }
                            : { id: 0, name: 'زبون خارج نطاق صلاحيتك', contactPrimary: false, restricted: true });
                    }
                    return next;
                });
            });
        }, 400);

        return () => { active = false; clearTimeout(timer); };
    }, [isOpen, contactNumbersKey, effectiveBranchId, initialData?.id, duplicateByNumber]);

    // A reopened modal must not carry the previous client's verdicts.
    useEffect(() => { if (!isOpen) setDuplicateByNumber(new Map()); }, [isOpen]);

    const primaryContact = contacts.find(c => c.isPrimary);
    const primaryDup = primaryContact?.number && primaryContact.number.length >= 6
        ? duplicateMap.get(primaryContact.number)
        : undefined;

    const assignableHrUsers = useMemo(() => {
        if (!canChooseAssignedOwner) return [];
        if (effectiveBranchId == null) return hrUsers;
        return hrUsers.filter(user => worksInBranch(user, Number(effectiveBranchId)));
    }, [canChooseAssignedOwner, effectiveBranchId, hrUsers]);

    // -- fromCandidate locking helpers --
    // effectiveLockedPhone: either explicit lockedPhone prop OR the candidate's mobile when fromCandidate
    const effectiveLockedPhone = useMemo(() => {
        if (lockedPhone) return lockedPhone;
        if (!fromCandidate || !initialData) return '';
        return initialData.contacts?.find(c => c.isPrimary)?.number
            || initialData.contacts?.[0]?.number
            || initialData.mobile
            || '';
    }, [lockedPhone, fromCandidate, initialData]);

    // fl = "field locked": returns true when fromCandidate and the value is non-empty (came from candidate)
    const fl = (val: string | undefined | null): boolean =>
        Boolean(fromCandidate && val !== '' && val !== null && val !== undefined);
    const firstNameLocked = fl(initialData?.firstName);
    const lastNameLocked = fl(initialData?.lastName);
    const nicknameLocked = fl(initialData?.nickname);
    const detailedAddressLocked = fl(initialData?.detailedAddress);
    const occupationLocked = fl(initialData?.occupation);

    // Historical candidates may carry only free-text address_text and no
    // geo_unit_id at all. Conversion must complete a structured sub-area (or
    // neighborhood) instead of silently creating another address-less client.
    const candidateGeoNeedsUpgrade = Boolean(
        fromCandidate && !(geoSelection.subId || geoSelection.neighborhoodId),
    );

    // Locked field style (amber = from candidate, distinct from emerald = verified phone)
    const lockedCls = 'bg-amber-50/40 border-amber-200 text-amber-800 cursor-not-allowed focus:ring-0';

    // -- Save --
    const handleSave = async () => {
        if (saveInFlightRef.current) return;
        const employeeReference = referralType === 'Employee'
            ? resolveEmployeeMediatorReference(employeeIdInput, employeeFound)
            : null;
        if (canChooseBranch && effectiveBranchId == null) {
            void alertDialog('يجب تحديد الفرع قبل حفظ العميل');
            return;
        }

        if (!firstName.trim()) {
            void alertDialog('الاسم الأول إلزامي');
            return;
        }

        if (!lastName.trim()) {
            void alertDialog('الكنية (العائلة) إلزامية');
            return;
        }

        const fullName = [firstName.trim(), fatherName.trim(), lastName.trim(), nickname.trim() ? '(' + nickname.trim() + ')' : ''].filter(Boolean).join(' ').trim();
        const primaryNumber = primaryContact?.number || contacts[0]?.number || '';

        if (!primaryNumber) {
            void alertDialog('يرجى ملء رقم هاتف رئيسي واحد على الأقل');
            return;
        }

        if (primaryDup) {
            void alertDialog('الرقم الأساسي مسجّل مسبقاً. اختر رقماً أساسياً آخر لحفظ البيانات.');
            return;
        }

        const invalidContact = contacts.find(contact => getContactValidationMessage(contact));
        if (invalidContact) {
            void alertDialog(getContactValidationMessage(invalidContact)!);
            return;
        }

        // Geo validation: skip when fromCandidate (geo is locked from candidate data)
        if ((!fromCandidate || candidateGeoNeedsUpgrade) && !(geoSelection.subId || geoSelection.neighborhoodId)) {
            void alertDialog('يجب اختيار ناحية على الأقل في العنوان — لا يمكن الاكتفاء بمحافظة أو منطقة');
            return;
        }

        // Referral validation: skip when fromCandidate (all referral data locked from candidate)
        if (!fromCandidate && referralType === 'Employee' && !employeeReference) {
            void alertDialog('يجب تحديد الموظف الوسيط');
            return;
        }

        if (!fromCandidate && referralType === 'Client' && !selectedClientId) {
            void alertDialog('يجب تحديد الزبون الوسيط');
            return;
        }

        // Personal: the snapshot already holds the right name — the stored one
        // when editing, the current user's when the type was just chosen.
        const resolvedReferrerName = referralType === 'Personal'
            ? (referralNameSnapshot.trim() || currentUserDisplayName)
            : referralType === 'Unknown'
                // `Unknown` describes how the name arrived, not that the mediator
                // is nameless. A snapshot inherited from a suggested name stays.
                ? (referralNameSnapshot.trim() || 'مجهول')
                : referralType === 'Employee'
                    ? (employeeReference?.fullName || '')
                    : referralType === 'Client'
                        ? (clientSearch.trim() || referralNameSnapshot.trim())
                        : referralNameSnapshot.trim();
        const resolvedReferralEntityId = referralType === 'Client'
            ? selectedClientId || undefined
            : referralType === 'Employee'
                ? employeeReference?.referralEntityId || undefined
                : undefined;
        // The editor owns the mediator's IDENTITY (type / name / entity). Its
        // provenance — source sheet, reason, referral address and the suggested
        // name it came from — belongs to the record and must survive the save.
        // These used to be hard-coded to null/'' here, so every save silently
        // detached the client from its referral sheet and lost the address.
        const existingPrimaryReferrer = (Array.isArray(initialData?.referrers)
            ? initialData.referrers[0]
            : null) as Record<string, any> | null;
        const existingReferralDate = existingPrimaryReferrer?.referralDate || initialData?.referralDate || '';
        const inheritedReferralAddress = existingPrimaryReferrer?.referralAddressText
            ?? existingPrimaryReferrer?.address
            ?? initialData?.referralAddressText
            ?? null;
        const resolvedPrimaryReferrer = referralType || resolvedReferrerName || resolvedReferralEntityId
            ? {
                id: resolvedReferralEntityId != null ? String(resolvedReferralEntityId) : `${referralType || 'referrer'}:${resolvedReferrerName || ''}`,
                type: referralType,
                name: resolvedReferrerName || '',
                channel: originChannel,
                address: inheritedReferralAddress,
                referrerType: referralType,
                referrerName: resolvedReferrerName || '',
                sourceChannel: originChannel,
                referralEntityId: resolvedReferralEntityId ?? null,
                referralDate: existingReferralDate,
                referralReason: existingPrimaryReferrer?.referralReason ?? (initialData as any)?.referralReason ?? '',
                referralSheetId: existingPrimaryReferrer?.referralSheetId ?? initialData?.referralSheetId ?? null,
                referralAddressText: inheritedReferralAddress,
                sourceCandidateId: existingPrimaryReferrer?.sourceCandidateId ?? null,
            }
            : null;
        // The editor changes the primary mediator only. Keep every additional
        // historical mediator instead of replacing the complete network array.
        const preservedAdditionalReferrers = Array.isArray(initialData?.referrers)
            ? initialData.referrers.slice(1)
            : [];
        const resolvedReferrers = resolvedPrimaryReferrer
            ? [resolvedPrimaryReferrer, ...preservedAdditionalReferrers]
            : preservedAdditionalReferrers;

        const keepStoredNotes = isEditMode && !notesEditedRef.current;
        const clearsNotes = isEditMode && notesEditedRef.current && isBlankRichText(notes);
        if (clearsNotes && !isBlankRichText(initialData?.notes)) {
            const confirmed = await confirmDialog({
                title: 'مسح ملاحظات الزبون',
                message: 'سيتم مسح ملاحظات هذا الزبون نهائياً من بطاقته. هل تريد المتابعة؟',
                confirmText: 'مسح الملاحظات',
                cancelText: 'رجوع',
                tone: 'danger',
            });
            if (!confirmed) return;
        }

        const clientPayload = {
            ...formData,
            firstName: firstName.trim(),
            fatherName: fatherName.trim(),
            lastName: lastName.trim(),
            nickname: nickname.trim() || undefined,
            name: fullName,
            mobile: primaryNumber,
            contacts: contacts.filter(c => c.number.trim()),
            gpsCoordinates: mapPosition ? { lat: mapPosition[0], lng: mapPosition[1] } : undefined,
            referrerType: referralType,
            sourceChannel: originChannel,
            referrerName: resolvedReferrerName || undefined,
            referralEntityId: resolvedReferralEntityId,
            referrers: resolvedReferrers,
            gender: (gender as any) || undefined,
            nationalId: nationalId.trim() || undefined,
            birthDate: birthDate || undefined,
            motherName: motherName.trim() || undefined,
            nationalIdRegistry: nationalIdRegistry.trim() || undefined,
            nationalIdIssuedBy: nationalIdIssuedBy.trim() || undefined,
            nationalIdIssueDate: nationalIdIssueDate || undefined,
            nationalIdBox: nationalIdBox.trim() || undefined,
            referralNotes: referralNotes.trim() || undefined,
            occupation: occupation.trim() || undefined,
            spouseOccupation: spouseOccupation.trim() || undefined,
            waterSource: waterSource.trim() || undefined,
            dataQuality: (dataQuality as any) || undefined,
            notes: keepStoredNotes ? undefined : clearsNotes ? '' : notes.trim() || undefined,
            ...(clearsNotes ? { clearNotes: true } : {}),
            branchId: effectiveBranchId == null ? undefined : Number(effectiveBranchId),
            assignmentUserIds: canChooseAssignedOwner ? assignmentUserIds : undefined,
        } as Client;

        // A ref closes the same-tick double-click window before React can
        // render the disabled state. Awaiting onSave keeps every ClientModal
        // consumer protected until its API operation has actually settled.
        saveInFlightRef.current = true;
        setIsSaving(true);
        try {
            await onSave(clientPayload);
        } finally {
            saveInFlightRef.current = false;
            setIsSaving(false);
        }
    };

    const handleClose = () => {
        if (!saveInFlightRef.current) onClose();
    };

    return (
        <Modal
            isOpen={isOpen}
            onClose={handleClose}
            closeOnBackdrop={!isSaving}
            closeOnEsc={!isSaving}
            hideCloseButton={isSaving}
            size="4xl"
            title={isEditMode ? 'تعديل بيانات الزبون' : 'إضافة زبون جديد'}
            footer={
                <div className="w-full flex items-center justify-between gap-3">
                    {primaryDup ? (
                        <div className="flex items-center gap-1.5 text-xs text-red-600 font-medium">
                            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                            الرقم الأساسي مكرر — لا يمكن الحفظ
                        </div>
                    ) : <div />}
                    <div className="flex gap-3">
                        <button disabled={isSaving} onClick={handleClose} className="px-5 py-2 rounded-lg text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 hover:border-slate-300 font-medium transition-all disabled:opacity-40 disabled:cursor-not-allowed">
                            إلغاء
                        </button>
                        <button
                            onClick={handleSave}
                            disabled={Boolean(primaryDup) || isSaving}
                            aria-busy={isSaving}
                            title={primaryDup ? 'الرقم الأساسي مسجّل مسبقاً' : undefined}
                            className="px-5 py-2 rounded-lg text-white bg-sky-600 hover:bg-sky-500 shadow-lg shadow-sky-500/20 font-bold transition-all flex items-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed disabled:shadow-none"
                        >
                            <Save className="w-4 h-4" />
                            <span>{isSaving ? 'جارٍ الحفظ...' : isEditMode ? 'حفظ التعديلات' : 'إضافة'}</span>
                        </button>
                    </div>
                </div>
            }
        >
                        {/* From-candidate banner */}
                        {fromCandidate && (
                            <div className="bg-amber-50 border-b border-amber-100 px-5 py-2.5 flex items-center gap-2 text-xs font-semibold text-amber-700 shrink-0">
                                <Lock className="w-3.5 h-3.5 shrink-0" />
                                البيانات المنقولة من الاسم المقترح محمية ومقيّدة — استكمل المعلومات الناقصة فقط
                            </div>
                        )}

                        {/* Tabs */}
                        <div className="bg-slate-50 px-2 sm:px-4 pt-3 border-b border-slate-200 flex gap-1 overflow-x-auto shrink-0 scrollbar-none sticky top-0 z-10">
                            {tabsDef.map(tab => (
                                <button
                                    key={tab.id}
                                    onClick={() => setActiveTab(tab.id)}
                                    className={`flex items-center gap-1.5 px-2.5 sm:px-4 py-2.5 text-xs sm:text-sm font-bold rounded-t-lg transition-all relative top-[1px] whitespace-nowrap shrink-0 ${activeTab === tab.id
                                        ? 'bg-white text-sky-600 border border-slate-200 border-b-white z-10 shadow-sm'
                                        : 'text-slate-500 hover:text-slate-700 hover:bg-slate-100'
                                        }`}
                                >
                                    <tab.icon className="w-4 h-4 shrink-0" />
                                    <span>{tab.label}</span>
                                </button>
                            ))}
                        </div>

                        {/* Content */}
                        <div className="p-4 sm:p-6 custom-scroll bg-white">

                            {/* ============ IDENTITY TAB ============ */}
                            {activeTab === 'identity' && (
                                <div className="space-y-4">
                                    {(canChooseBranch || canChooseAssignedOwner || (isEditMode && initialData?.branchId != null)) && (
                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 rounded-2xl border border-slate-200 bg-slate-50 p-4">
                                            {isEditMode && initialData?.branchId != null && (
                                                <div className="space-y-1">
                                                    <label className="text-xs font-semibold text-slate-500">
                                                        الفرع التشغيلي
                                                    </label>
                                                    <div className="w-full border border-slate-200 rounded-lg px-3 py-2.5 text-sm bg-slate-100 text-slate-600">
                                                        {initialData.branchName ?? `الفرع #${initialData.branchId}`}
                                                    </div>
                                                    <p className="text-xs text-slate-400">
                                                        لا يمكن تغيير الفرع من نموذج التعديل؛ النقل بين الفروع يتطلب عملية نقل مخصصة.
                                                    </p>
                                                    <p className="text-xs text-slate-400">
                                                        ملكية الزبون تُدار من تبويب «الملكية» في صفحة الزبون.
                                                    </p>
                                                </div>
                                            )}
                                            {canChooseBranch && (
                                                <div className="space-y-1">
                                                    <label className="text-xs font-semibold text-slate-500">
                                                        الفرع التشغيلي <span className="text-red-500">*</span>
                                                    </label>
                                                    <Select<string>
                                                        value={selectedBranchId === '' ? '' : String(selectedBranchId)}
                                                        onChange={(v) => {
                                                            setSelectedBranchId(v ? Number(v) : '');
                                                            handleGeoChange({ govId: '', regionId: '', subId: '', neighborhoodId: '' });
                                                            setAssignmentUserIds([]);
                                                        }}
                                                        ariaLabel="الفرع التشغيلي"
                                                        className="w-full"
                                                        options={[
                                                            { value: '', label: 'اختر الفرع' },
                                                            ...branches.map(branch => ({ value: String(branch.id), label: branch.name })),
                                                        ]}
                                                    />
                                                    <p className="text-xs text-slate-400">
                                                        هذا هو الفرع التشغيلي للعميل، وليس فلتر عرض فقط.
                                                    </p>
                                                </div>
                                            )}

                                            {canChooseAssignedOwner && (
                                                <div className="space-y-1.5" ref={assignDropdownRef}>
                                                    <label className="text-xs font-semibold text-slate-500">المسؤولون عن العميل</label>

                                                    {/* Trigger button */}
                                                    <button
                                                        type="button"
                                                        onClick={() => setAssignDropdownOpen(prev => !prev)}
                                                        className="w-full flex items-center justify-between border border-slate-200 rounded-lg px-3 py-2.5 text-sm bg-white hover:border-sky-400 focus:outline-none focus:border-sky-500 transition-colors"
                                                    >
                                                        <span className={assignmentUserIds.length === 0 ? 'text-slate-400' : 'text-slate-700 font-medium'}>
                                                            {assignmentUserIds.length === 0
                                                                ? 'اختر المسؤولين...'
                                                                : `${assignmentUserIds.length} مسؤول مختار`}
                                                        </span>
                                                        <ChevronDown className={`w-4 h-4 text-slate-400 transition-transform duration-150 ${assignDropdownOpen ? 'rotate-180' : ''}`} />
                                                    </button>

                                                    {/* Dropdown list */}
                                                    {assignDropdownOpen && (
                                                        <div className="w-full bg-white border border-slate-200 rounded-xl shadow-lg max-h-52 overflow-y-auto divide-y divide-slate-50">
                                                            {assignableHrUsers.length === 0 ? (
                                                                <p className="px-3 py-4 text-xs text-slate-400 text-center">لا يوجد مستخدمون مؤهلون للإسناد في هذا الفرع</p>
                                                            ) : (
                                                                assignableHrUsers.map(user => {
                                                                    const checked = assignmentUserIds.includes(user.id);
                                                                    return (
                                                                        <label key={user.id} className="flex items-center gap-2.5 px-3 py-2.5 cursor-pointer hover:bg-slate-50 transition-colors select-none">
                                                                            <Checkbox
                                                                                bare
                                                                                checked={checked}
                                                                                onCheckedChange={isChecked => {
                                                                                    if (isChecked) {
                                                                                        setAssignmentUserIds(prev => [...prev, user.id]);
                                                                                    } else {
                                                                                        setAssignmentUserIds(prev => prev.filter(id => id !== user.id));
                                                                                    }
                                                                                }}
                                                                            />
                                                                            <div>
                                                                                <div className="text-sm text-slate-700 font-medium">{user.name}</div>
                                                                                {user.role_display_name && (
                                                                                    <div className="text-xs text-slate-400">{user.role_display_name}</div>
                                                                                )}
                                                                            </div>
                                                                        </label>
                                                                    );
                                                                })
                                                            )}
                                                        </div>
                                                    )}

                                                    {/* Selected chips */}
                                                    {assignmentUserIds.length > 0 && (
                                                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                                                            {assignmentUserIds.map(uid => {
                                                                const user = assignableHrUsers.find(u => u.id === uid);
                                                                if (!user) return null;
                                                                return (
                                                                    <span key={uid} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-100 text-sky-700 text-xs font-bold border border-sky-200">
                                                                        {user.name}
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => setAssignmentUserIds(prev => prev.filter(id => id !== uid))}
                                                                            className="hover:text-sky-900 ml-0.5"
                                                                        >
                                                                            <X className="w-2.5 h-2.5" />
                                                                        </button>
                                                                    </span>
                                                                );
                                                            })}
                                                        </div>
                                                    )}

                                                    <p className="text-xs text-slate-400">
                                                        تضم القائمة الموظفين المؤهلين لإسناد الزبائن إليهم.
                                                    </p>
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                        <div className="space-y-1">
                                            <label className="text-xs font-semibold text-slate-500 flex items-center gap-1">
                                                الاسم الأول <span className="text-red-500">*</span>
                                                {firstNameLocked && <Lock className="w-2.5 h-2.5 text-amber-500" />}
                                            </label>
                                            <input
                                                value={firstName}
                                                onChange={e => !firstNameLocked && setFirstName(e.target.value)}
                                                readOnly={firstNameLocked}
                                                className={`w-full border rounded-lg px-3 py-2.5 text-sm focus:outline-none ${firstNameLocked ? lockedCls : 'border-slate-200 focus:border-sky-500'}`}
                                                placeholder="مثال: أحمد"
                                            />
                                        </div>
                                        <div className="space-y-1">
                                            <label className="text-xs font-semibold text-slate-500">اسم الأب</label>
                                            <input value={fatherName} onChange={e => setFatherName(e.target.value)} className="w-full border border-slate-200 rounded-lg px-3 py-2.5 text-sm focus:border-sky-500 focus:outline-none" placeholder="مثال: خالد" />
                                        </div>
                                        <div className="space-y-1">
                                            <label className="text-xs font-semibold text-slate-500 flex items-center gap-1">
                                                الكنية (العائلة) <span className="text-red-500">*</span>
                                                {lastNameLocked && <Lock className="w-2.5 h-2.5 text-amber-500" />}
                                            </label>
                                            <input
                                                value={lastName}
                                                onChange={e => !lastNameLocked && setLastName(e.target.value)}
                                                readOnly={lastNameLocked}
                                                className={`w-full border rounded-lg px-3 py-2.5 text-sm focus:outline-none ${lastNameLocked ? lockedCls : 'border-slate-200 focus:border-sky-500'}`}
                                                placeholder="مثال: زيتون"
                                            />
                                        </div>
                                        <div className="space-y-1">
                                            <label className="text-xs font-semibold text-slate-500 flex items-center gap-1">
                                                اللقب
                                                {nicknameLocked && <Lock className="w-2.5 h-2.5 text-amber-500" />}
                                            </label>
                                            <input
                                                value={nickname}
                                                onChange={e => !nicknameLocked && setNickname(e.target.value)}
                                                readOnly={nicknameLocked}
                                                className={`w-full border rounded-lg px-3 py-2.5 text-sm focus:outline-none ${nicknameLocked ? lockedCls : 'border-slate-200 focus:border-sky-500'}`}
                                                placeholder="مثال: أبو أيوب"
                                            />
                                        </div>
                                    </div>

                                </div>
                            )}

                            {/* ============ CONTACT TAB ============ */}
                            {activeTab === 'contact' && (
                                <div className="space-y-3">
                                    {/* Primary duplicate warning banner */}
                                    {primaryDup && (
                                        <div className="bg-red-50 border border-red-200 rounded-xl p-3 flex items-start gap-2 text-xs text-red-700">
                                            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-500" />
                                            <div>
                                                <span className="font-bold">الرقم الأساسي مكرر!</span>{' '}
                                                يجب تغيير الرقم الأساسي لحفظ البيانات.
                                            </div>
                                        </div>
                                    )}

                                    <AnimatePresence initial={false}>
                                        {contacts.map((c) => {
                                            const dup = c.number && c.number.length >= 6
                                                ? duplicateMap.get(c.number)
                                                : undefined;
                                            const isDupPrimary = Boolean(dup) && !c.isPrimary;
                                            // Locked = verified phone (smart search) OR candidate phone
                                            const isLocked = Boolean(effectiveLockedPhone && c.number === effectiveLockedPhone && c.isPrimary);
                                            const lockSource = lockedPhone ? 'smart' : 'candidate'; // to differentiate badge text
                                            const hasInvalidNumber = isInvalidContactNumber(c) || c.status === 'invalid';

                                            return (
                                            <motion.div
                                                key={c.id}
                                                initial={{ opacity: 0, height: 0 }}
                                                animate={{ opacity: 1, height: 'auto' }}
                                                exit={{ opacity: 0, height: 0 }}
                                                className={`rounded-xl p-3 border space-y-2.5 ${
                                                    isLocked
                                                        ? lockSource === 'smart' ? 'bg-emerald-50/40 border-emerald-200' : 'bg-amber-50/40 border-amber-200'
                                                        : hasInvalidNumber
                                                        ? 'bg-red-50/40 border-red-200'
                                                        : c.isPrimary && dup
                                                        ? 'bg-red-50/40 border-red-300'
                                                        : dup
                                                        ? 'bg-amber-50/30 border-amber-200'
                                                        : 'bg-slate-50 border-slate-100'
                                                }`}
                                            >
                                                {/* Locked badge */}
                                                {isLocked && (
                                                    <div className={`flex items-center gap-1.5 text-xs font-bold rounded-lg px-2.5 py-1 w-fit border ${
                                                        lockSource === 'smart'
                                                            ? 'text-emerald-700 bg-emerald-100 border-emerald-200'
                                                            : 'text-amber-700 bg-amber-100 border-amber-200'
                                                    }`}>
                                                        <Lock className="w-3 h-3 shrink-0" />
                                                        {lockSource === 'smart'
                                                            ? 'رقم محقق من التحقق الذكي — لا يمكن تعديله'
                                                            : 'رقم منقول من الاسم المقترح — لا يمكن تعديله'}
                                                    </div>
                                                )}

                                                {/* Row 1: Type + Number + Duplicate badge + Remove */}
                                                <div className="flex items-center gap-2">
                                                    <Select
                                                        value={c.type}
                                                        onChange={v => !isLocked && updateContact(c.id, 'type', v as ContactType)}
                                                        disabled={isLocked}
                                                        size="sm"
                                                        className="min-w-[110px]"
                                                        options={Object.entries(contactTypeConfig).map(([key, cfg]) => ({
                                                            value: key as ContactType,
                                                            label: `${cfg.emoji} ${cfg.label}`,
                                                        }))}
                                                    />

                                                    {c.type === 'mobile' && (
                                                        <span className="bg-slate-100 border border-slate-200 rounded-lg px-3 py-2 text-xs font-mono text-slate-600 select-none shrink-0" dir="ltr">+963</span>
                                                    )}

                                                    {c.type === 'landline' && !isLocked && (
                                                        <input
                                                            type="text"
                                                            value={c.areaCode || ''}
                                                            onChange={e => {
                                                                const v = e.target.value.replace(/\D/g, '').slice(0, 3);
                                                                updateContact(c.id, 'areaCode', v);
                                                            }}
                                                            placeholder="011"
                                                            dir="ltr"
                                                            maxLength={3}
                                                            className="bg-white border border-slate-200 rounded-lg px-2.5 py-2 text-xs font-mono text-slate-800 placeholder:text-slate-300 focus:border-sky-500 focus:outline-none w-[60px] text-center"
                                                        />
                                                    )}

                                                    <input
                                                        type="text"
                                                        value={c.number}
                                                        readOnly={isLocked}
                                                        onChange={e => {
                                                            if (isLocked) return;
                                                            let v = e.target.value.replace(/\D/g, '');
                                                            v = normalizeContactNumberInput(c.type, c.status, v, c.number);
                                                            updateContact(c.id, 'number', v);
                                                        }}
                                                        placeholder={c.type === 'mobile' ? SYRIAN_MOBILE_HINT : c.type === 'landline' ? 'XXXXXXX' : 'الرقم...'}
                                                        dir="ltr"
                                                        maxLength={c.type === 'mobile' ? 10 : c.type === 'landline' ? 7 : 15}
                                                        className={`flex-1 border rounded-lg px-3 py-2 text-sm font-mono text-slate-800 placeholder:text-slate-300 focus:outline-none ${
                                                            isLocked
                                                                ? lockSource === 'smart'
                                                                    ? 'bg-emerald-50 border-emerald-300 text-emerald-800 cursor-default focus:ring-0'
                                                                    : 'bg-amber-50/40 border-amber-200 text-amber-800 cursor-not-allowed focus:ring-0'
                                                                : hasInvalidNumber
                                                                ? 'bg-white border-red-300 text-red-700 focus:border-red-400'
                                                                : dup
                                                                ? 'bg-white border-amber-300 focus:border-amber-400'
                                                                : 'bg-white border-slate-200 focus:border-sky-500'
                                                        }`}
                                                    />

                                                    <button
                                                        type="button"
                                                        onClick={() => !isLocked && removeContact(c.id)}
                                                        disabled={isLocked}
                                                        title={isLocked ? 'لا يمكن حذف الرقم المحقق' : 'حذف الرقم'}
                                                        className={`w-8 h-8 rounded-lg flex items-center justify-center transition-all border shrink-0 ${
                                                            isLocked
                                                                ? 'text-slate-200 border-transparent cursor-not-allowed'
                                                                : 'text-slate-300 hover:text-red-500 hover:bg-red-50 border-transparent hover:border-red-100'
                                                        }`}
                                                    >
                                                        <Trash2 className="w-3.5 h-3.5" />
                                                    </button>
                                                </div>

                                                {/* Duplicate badge */}
                                                {dup && (
                                                    <div className={`flex items-center gap-1.5 text-xs font-bold px-2.5 py-1 rounded-lg border w-fit ${
                                                        c.isPrimary
                                                            ? 'bg-red-100 text-red-700 border-red-200'
                                                            : 'bg-amber-100 text-amber-700 border-amber-200'
                                                    }`}>
                                                        <AlertCircle className="w-3 h-3 shrink-0" />
                                                        الرقم مسجّل مسبقاً
                                                    </div>
                                                )}

                                                {hasInvalidNumber && (
                                                    <div className="flex items-center gap-1.5 text-xs font-bold px-2.5 py-1 rounded-lg border w-fit bg-red-100 text-red-700 border-red-200">
                                                        <AlertCircle className="w-3 h-3 shrink-0" />
                                                        رقم موبايل غير مطابق للصيغة 09XXXXXXXX
                                                    </div>
                                                )}

                                                {/* Row 2: Label + Status + WhatsApp + Primary */}
                                                <div className="flex items-center gap-2">
                                                    <input
                                                        type="text"
                                                        value={c.label}
                                                        onChange={e => updateContact(c.id, 'label', e.target.value)}
                                                        placeholder="العلاقة (شخصي، زوجة، ابن...)"
                                                        className="flex-1 bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs text-slate-700 placeholder:text-slate-300 focus:border-sky-500 focus:outline-none"
                                                    />

                                                    <Select
                                                        value={c.status}
                                                        onChange={v => updateContact(c.id, 'status', v as ContactStatus)}
                                                        size="sm"
                                                        className="min-w-[110px]"
                                                        options={Object.entries(contactStatusConfig).map(([key, cfg]) => ({
                                                            value: key as ContactStatus,
                                                            label: cfg.label,
                                                        }))}
                                                    />

                                                    <button
                                                        type="button"
                                                        onClick={() => updateContact(c.id, 'hasWhatsApp', !c.hasWhatsApp)}
                                                        className={`w-8 h-8 rounded-lg flex items-center justify-center transition-all border shrink-0 ${c.hasWhatsApp
                                                            ? 'bg-green-50 border-green-200 text-green-600'
                                                            : 'bg-white border-slate-200 text-slate-300 hover:text-slate-400'
                                                            }`}
                                                        title={c.hasWhatsApp ? 'يدعم واتساب' : 'بدون واتساب'}
                                                    >
                                                        <MessageCircle className="w-3.5 h-3.5" />
                                                    </button>

                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            if (isDupPrimary || isLocked || Boolean(effectiveLockedPhone && !isLocked)) return;
                                                            setPrimary(c.id);
                                                        }}
                                                        disabled={isDupPrimary || Boolean(effectiveLockedPhone && !isLocked)}
                                                        title={
                                                            isLocked ? 'الرقم الأساسي محقق ومحمي' :
                                                            effectiveLockedPhone && !isLocked ? 'لا يمكن تغيير الرقم الأساسي المحمي' :
                                                            isDupPrimary ? 'لا يمكن تعيين رقم مكرر كرقم أساسي' :
                                                            'تعيين كرقم أساسي'
                                                        }
                                                        className={`w-8 h-8 rounded-lg flex items-center justify-center transition-all border shrink-0 ${
                                                            c.isPrimary
                                                                ? dup ? 'bg-red-50 border-red-300' : 'bg-sky-50 border-sky-200'
                                                                : isDupPrimary
                                                                    ? 'bg-slate-50 border-slate-200 opacity-40 cursor-not-allowed'
                                                                    : 'bg-white border-slate-200 hover:border-slate-300'
                                                        }`}
                                                    >
                                                        <div className={`w-3 h-3 rounded-full border-2 flex items-center justify-center ${
                                                            c.isPrimary
                                                                ? dup ? 'border-red-500' : 'border-sky-500'
                                                                : 'border-slate-300'
                                                        }`}>
                                                            {c.isPrimary && <div className={`w-1.5 h-1.5 rounded-full ${dup ? 'bg-red-500' : 'bg-sky-500'}`} />}
                                                        </div>
                                                    </button>
                                                </div>
                                            </motion.div>
                                            );
                                        })}
                                    </AnimatePresence>

                                    <button type="button" onClick={addContact} className="w-full flex items-center justify-center gap-2 py-2.5 rounded-lg border-2 border-dashed border-slate-200 text-slate-500 hover:border-sky-300 hover:text-sky-600 hover:bg-sky-50/50 transition-all text-sm font-medium">
                                        <Plus className="w-4 h-4" />
                                        <span>إضافة رقم</span>
                                    </button>
                                </div>
                            )}

                            {/* ============ LOCATION TAB ============ */}
                            {activeTab === 'location' && (
                                <div className="space-y-4">
                                    <GeoSmartSearch
                                        geoUnits={branchGeoUnits}
                                        value={geoSelection}
                                        onChange={handleGeoChange}
                                        label="العنوان"
                                        required
                                        placeholder="ابحث عن ناحية أو حي..."
                                        disabled={fl(initialData?.neighborhood) && !candidateGeoNeedsUpgrade}
                                        minSelectableLevel={3}
                                        invalid={candidateGeoNeedsUpgrade}
                                    />
                                    {fl(initialData?.neighborhood) && !candidateGeoNeedsUpgrade && (
                                        <p className="text-xs text-amber-600 font-medium flex items-center gap-1.5 -mt-2">
                                            <Lock className="w-3.5 h-3.5 shrink-0" />
                                            العنوان منقول من الاسم المقترح — لا يمكن تعديله
                                        </p>
                                    )}
                                    {!fl(initialData?.neighborhood) && !(geoSelection.subId || geoSelection.neighborhoodId) && (
                                        <p className="text-xs text-amber-600 font-medium flex items-center gap-1.5 -mt-2">
                                            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                            يجب اختيار ناحية على الأقل — لا يمكن الاكتفاء بمحافظة أو منطقة
                                        </p>
                                    )}
                                    {candidateGeoNeedsUpgrade && (
                                        <p className="text-xs text-red-600 font-medium flex items-center gap-1.5 -mt-2">
                                            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                            عنوان الاسم المقترح غير كاف لإنشاء زبون — يجب تحديد ناحية على الأقل.
                                        </p>
                                    )}
                                    <div className="space-y-1">
                                        <label className="text-xs font-semibold text-slate-500 flex items-center gap-1">
                                            العنوان التفصيلي
                                            {detailedAddressLocked && <Lock className="w-2.5 h-2.5 text-amber-500" />}
                                        </label>
                                        <textarea
                                            value={formData.detailedAddress || ''}
                                            onChange={e => !detailedAddressLocked && updateForm('detailedAddress', e.target.value)}
                                            readOnly={detailedAddressLocked}
                                            className={`w-full border rounded-lg px-3 py-2 text-sm focus:outline-none min-h-[60px] resize-none ${detailedAddressLocked ? lockedCls : 'border-slate-200 focus:border-sky-500'}`}
                                        />
                                    </div>

                                    {/* Map */}
                                    <div className="space-y-1.5">
                                        <div className="flex items-center justify-between">
                                            <label className="text-xs font-semibold text-slate-500 flex items-center gap-1.5">
                                                <MapPinned className="w-3.5 h-3.5" />
                                                <span>تحديد الموقع على الخريطة</span>
                                            </label>
                                            {mapPosition && (
                                                <span className="text-xs font-mono text-slate-400" dir="ltr">
                                                    {mapPosition[0].toFixed(5)}, {mapPosition[1].toFixed(5)}
                                                </span>
                                            )}
                                        </div>
                                        <MapPicker position={mapPosition} onLocationSelect={handleLocationSelect} />
                                    </div>
                                </div>
                            )
                            }

                            {/* ============ REFERRAL TAB ============ */}
                            {
                                activeTab === 'referral' && (
                                    <div className="space-y-4">
                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                            <div>
                                                <label className="block text-xs font-semibold text-slate-500 mb-1.5 flex items-center gap-1">
                                                    نوع الوسيط *
                                                    {fromCandidate && <Lock className="w-2.5 h-2.5 text-amber-500" />}
                                                </label>
                                                <Select<ReferralType>
                                                    value={referralType}
                                                    onChange={handleReferralTypeChange}
                                                    disabled={fromCandidate}
                                                    ariaLabel="نوع الوسيط"
                                                    className="w-full"
                                                    options={[
                                                        { value: 'Personal', label: 'شخصي' },
                                                        { value: 'Employee', label: 'موظف' },
                                                        { value: 'Client', label: 'زبون' },
                                                        { value: 'Unknown', label: 'مجهول' },
                                                    ]}
                                                />
                                            </div>
                                            <div>
                                                <label className="block text-xs font-semibold text-slate-500 mb-1.5 flex items-center gap-1">
                                                    طريقة التواصل *
                                                    {fromCandidate && <Lock className="w-2.5 h-2.5 text-amber-500" />}
                                                </label>
                                                <Select<ReferralOriginChannel>
                                                    value={originChannel}
                                                    onChange={setOriginChannel}
                                                    disabled={fromCandidate}
                                                    ariaLabel="طريقة التواصل"
                                                    className="w-full"
                                                    options={[
                                                        { value: 'Acquaintance', label: 'معرفة شخصية' },
                                                        { value: 'PhoneCall', label: 'مكالمة هاتفية' },
                                                        { value: 'SocialMedia', label: 'سوشال ميديا' },
                                                        { value: 'Campaign', label: 'حملة إعلانية' },
                                                    ]}
                                                />
                                            </div>
                                        </div>

                                        {/* Referrer name — locked display when fromCandidate */}
                                        {fromCandidate ? (
                                            <div>
                                                <label className="block text-xs font-semibold text-slate-500 mb-1.5 flex items-center gap-1">
                                                    اسم الوسيط *
                                                    <Lock className="w-2.5 h-2.5 text-amber-500" />
                                                </label>
                                                <input
                                                    type="text"
                                                    value={referralNameSnapshot}
                                                    readOnly
                                                    className={`w-full p-2.5 rounded-xl border text-sm font-bold ${lockedCls}`}
                                                />
                                            </div>
                                        ) : (
                                            <>
                                                {referralType === 'Employee' && (
                                                    <div>
                                                        <label className="block text-xs font-semibold text-slate-600 mb-1.5">الرقم الوظيفي *</label>
                                                        <div className="flex items-center gap-3">
                                                            <input
                                                                type="text"
                                                                value={employeeIdInput}
                                                                onChange={(e) => {
                                                                    setEmployeeIdInput(e.target.value);
                                                                    setEmployeeFound(null);
                                                                    setEmployeeSearchError('');
                                                                    setReferralNameSnapshot('');
                                                                }}
                                                                onBlur={handleEmployeeBlur}
                                                                placeholder="أدخل رقم الموظف..."
                                                                className="w-1/2 p-2.5 rounded-xl border border-slate-200 bg-white text-sm focus:border-sky-500 focus:outline-none"
                                                            />
                                                            <button
                                                                type="button"
                                                                onClick={handleEmployeeBlur}
                                                                className="px-3 py-2.5 rounded-xl bg-sky-50 border border-sky-200 text-sky-700 text-xs font-bold hover:bg-sky-100"
                                                            >
                                                                اعتماد
                                                            </button>
                                                            {employeeFound && (
                                                                <div className="flex items-center gap-2 text-emerald-600 font-bold bg-emerald-50 px-3 py-2 rounded-lg border border-emerald-100 flex-1 text-sm">
                                                                    <CheckCircle className="w-5 h-5" />
                                                                    {formatEmployeeMediatorLabel(employeeFound)}
                                                                </div>
                                                            )}
                                                            {employeeSearchError && (
                                                                <div className="flex items-center gap-2 text-red-600 font-bold bg-red-50 px-3 py-2 rounded-lg border border-red-100 flex-1 text-sm">
                                                                    <AlertCircle className="w-5 h-5" />
                                                                    {employeeSearchError}
                                                                </div>
                                                            )}
                                                        </div>
                                                    </div>
                                                )}

                                                {referralType === 'Client' && (
                                                    <div ref={clientSearchRef} className="relative">
                                                        <label className="block text-xs font-semibold text-slate-600 mb-1.5">اسم الوسيط *</label>
                                                        {!mediatorHasAny && !mediatorLoading ? (
                                                            <p className="text-xs text-slate-400 italic py-2 px-1">
                                                                لا يوجد زبائن متاحون كوسيط ضمن صلاحياتك.
                                                            </p>
                                                        ) : (
                                                            <>
                                                                <input
                                                                    type="text"
                                                                    value={clientSearch}
                                                                    onChange={(e) => handleClientSearch(e.target.value)}
                                                                    onFocus={() => handleClientSearch(clientSearch)}
                                                                    placeholder="ابحث عن الزبون بالاسم أو رقم الهاتف..."
                                                                    className="w-full px-4 py-3 rounded-xl border border-slate-200 bg-white text-sm focus:border-sky-500 focus:outline-none"
                                                                />
                                                                {clientSuggestions.length > 0 && (
                                                                    <div className="absolute top-full mt-1 w-full bg-white border border-slate-200 rounded-xl shadow-xl z-10 overflow-hidden">
                                                                        {clientSuggestions.map(client => (
                                                                            <button
                                                                                key={client.id}
                                                                                onClick={() => handleSelectClient(client)}
                                                                                className="w-full text-right px-4 py-3 hover:bg-slate-50 border-b border-slate-50 last:border-0 transition-colors flex items-center justify-between"
                                                                            >
                                                                                <div className="flex flex-col items-start gap-1">
                                                                                    <span className="font-bold text-slate-700 text-sm">{client.name}</span>
                                                                                    <span className={`text-xs px-2 py-0.5 rounded-full border font-bold ${getClientLifecycleStage(client) === 'OP'
                                                                                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                                                                        : getClientLifecycleStage(client) === 'FOP'
                                                                                            ? 'bg-amber-50 text-amber-700 border-amber-200'
                                                                                            : 'bg-slate-50 text-slate-600 border-slate-200'
                                                                                        }`}>
                                                                                        {getClientLifecycleStage(client) === 'OP' ? 'زبون OP' : getClientLifecycleStage(client) === 'FOP' ? 'زبون محتمل FOP' : 'اسم مرشح'}
                                                                                    </span>
                                                                                </div>
                                                                                <span className="text-xs text-slate-400 font-mono" dir="ltr">
                                                                                    {client.contacts.find(con => con.isPrimary)?.number || client.contacts[0]?.number || '--'}
                                                                                </span>
                                                                            </button>
                                                                        ))}
                                                                    </div>
                                                                )}
                                                            </>
                                                        )}
                                                    </div>
                                                )}

                                                {(referralType === 'Personal' || referralType === 'Unknown') && (
                                                    <div>
                                                        <label className="block text-xs font-semibold text-slate-600 mb-1.5">اسم الوسيط *</label>
                                                        <input
                                                            type="text"
                                                            value={referralNameSnapshot}
                                                            readOnly
                                                            className="w-full p-2.5 rounded-xl border border-slate-200 bg-slate-50 text-slate-600 font-bold cursor-not-allowed text-sm focus:border-sky-500 focus:outline-none"
                                                        />
                                                        {referralType === 'Personal' && (
                                                            <p className="mt-1 text-xs text-slate-400">
                                                                يتم اعتماد اسم المستخدم الحالي تلقائياً عند اختيار وسيط شخصي.
                                                            </p>
                                                        )}
                                                    </div>
                                                )}
                                            </>
                                        )}

                                        {/* ملاحظات الوسيط — always editable */}
                                        <div>
                                            <label className="block text-xs font-semibold text-slate-600 mb-1.5">ملاحظات الوسيط</label>
                                            <textarea
                                                value={referralNotes}
                                                onChange={e => setReferralNotes(e.target.value)}
                                                placeholder="أي ملاحظات تخص الوسيط أو طريقة التواصل..."
                                                rows={3}
                                                className="w-full p-2.5 rounded-xl border border-slate-200 bg-white text-sm focus:border-sky-500 focus:outline-none resize-none"
                                            />
                                        </div>
                                    </div>
                                )
                            }

                            {/* ============ CONTRACT TAB ============ */}
                            {activeTab === 'contract' && (
                                <div className="space-y-5">
                                    {/* Gender */}
                                    <div className="space-y-2">
                                        <label className="text-xs font-semibold text-slate-500">الجنس</label>
                                        <div className="flex gap-3">
                                            <button
                                                type="button"
                                                onClick={() => setGender(gender === 'male' ? '' : 'male')}
                                                className={`flex-1 flex items-center justify-center gap-2 py-2.5 rounded-xl border text-sm font-bold transition-all ${gender === 'male' ? 'bg-sky-50 border-sky-300 text-sky-700' : 'bg-white border-slate-200 text-slate-500 hover:border-sky-200 hover:text-sky-600'}`}
                                            >
                                                <svg width="18" height="18" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" className="shrink-0">
                                                    <circle cx="32" cy="20" r="12" fill="currentColor" opacity="0.9" />
                                                    <path d="M14 56c0-9.941 8.059-18 18-18s18 8.059 18 18H14z" fill="currentColor" opacity="0.75" />
                                                </svg>
                                                ذكر
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setGender(gender === 'female' ? '' : 'female')}
                                                className={`flex-1 flex items-center justify-center gap-2 py-2.5 rounded-xl border text-sm font-bold transition-all ${gender === 'female' ? 'bg-rose-50 border-rose-300 text-rose-700' : 'bg-white border-slate-200 text-slate-500 hover:border-rose-200 hover:text-rose-600'}`}
                                            >
                                                <svg width="18" height="18" viewBox="0 0 64 64" fill="none" xmlns="http://www.w3.org/2000/svg" className="shrink-0">
                                                    <ellipse cx="32" cy="21" rx="16" ry="14" fill="currentColor" opacity="0.5" />
                                                    <ellipse cx="32" cy="22" rx="10" ry="11" fill="white" opacity="0.85" />
                                                    <path d="M16 28 Q16 40 32 40 Q48 40 48 28 Q44 36 32 36 Q20 36 16 28z" fill="currentColor" opacity="0.5" />
                                                    <path d="M12 56c0-11 9-20 20-20s20 9 20 20H12z" fill="currentColor" opacity="0.7" />
                                                </svg>
                                                أنثى
                                            </button>
                                        </div>
                                    </div>

                                    {/* Mother Name + Birth Date */}
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                        <div className="space-y-1">
                                            <label className="text-xs font-semibold text-slate-500">اسم الأم</label>
                                            <input type="text" value={motherName} onChange={e => setMotherName(e.target.value)}
                                                placeholder="اسم الأم"
                                                className="w-full border border-slate-200 rounded-lg px-3 py-2.5 text-sm focus:border-sky-500 focus:outline-none" />
                                        </div>
                                        <div className="space-y-1">
                                            <label className="text-xs font-semibold text-slate-500">تاريخ الميلاد</label>
                                            <DateField
                                                value={birthDate}
                                                onChange={setBirthDate}
                                                className="w-full border border-slate-200 rounded-lg px-3 py-2.5 text-sm focus:border-sky-500 focus:outline-none"
                                            />
                                        </div>
                                    </div>

                                    {/* National ID */}
                                    <div className="space-y-1">
                                        <label className="text-xs font-semibold text-slate-500">رقم الهوية الوطنية</label>
                                        <input
                                            type="text"
                                            value={nationalId}
                                            onChange={e => {
                                                const v = e.target.value.replace(/\D/g, '').slice(0, 11);
                                                setNationalId(v);
                                            }}
                                            placeholder="000000000000"
                                            dir="ltr"
                                            maxLength={11}
                                            className={`w-full border rounded-lg px-3 py-2.5 text-sm font-mono focus:outline-none transition-colors ${
                                                nationalId.length > 0 && nationalId.length < 11
                                                    ? 'border-amber-300 focus:border-amber-400 bg-amber-50/30'
                                                    : nationalId.length === 11
                                                    ? 'border-emerald-300 focus:border-emerald-400 bg-emerald-50/20'
                                                    : 'border-slate-200 focus:border-sky-500'
                                            }`}
                                        />
                                        {nationalId.length > 0 && nationalId.length < 11 && (
                                            <p className="text-xs text-amber-600 font-medium">
                                                {11 - nationalId.length} خانة متبقية
                                            </p>
                                        )}
                                        {nationalId.length === 11 && (
                                            <p className="text-xs text-emerald-600 font-medium flex items-center gap-1">
                                                <CheckCircle className="w-3 h-3" /> مكتمل
                                            </p>
                                        )}
                                    </div>

                                    {/* Registry + Box */}
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                        <div className="space-y-1">
                                            <label className="text-xs font-semibold text-slate-500">القيد</label>
                                            <input type="text" value={nationalIdRegistry} onChange={e => setNationalIdRegistry(e.target.value)}
                                                placeholder="رقم القيد"
                                                className="w-full border border-slate-200 rounded-lg px-3 py-2.5 text-sm focus:border-sky-500 focus:outline-none" />
                                        </div>
                                        <div className="space-y-1">
                                            <label className="text-xs font-semibold text-slate-500">الخانة</label>
                                            <input type="text" value={nationalIdBox} onChange={e => setNationalIdBox(e.target.value)}
                                                placeholder="رقم أو اسم الخانة"
                                                className="w-full border border-slate-200 rounded-lg px-3 py-2.5 text-sm focus:border-sky-500 focus:outline-none" />
                                        </div>
                                    </div>

                                    {/* Issued By + Issue Date */}
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                        <div className="space-y-1">
                                            <label className="text-xs font-semibold text-slate-500">أمانة السجل المدني</label>
                                            <input type="text" value={nationalIdIssuedBy} onChange={e => setNationalIdIssuedBy(e.target.value)}
                                                placeholder="أمين السجل المدني"
                                                className="w-full border border-slate-200 rounded-lg px-3 py-2.5 text-sm focus:border-sky-500 focus:outline-none" />
                                        </div>
                                        <div className="space-y-1">
                                            <label className="text-xs font-semibold text-slate-500">تاريخ منح الهوية</label>
                                            <DateField value={nationalIdIssueDate} onChange={setNationalIdIssueDate}
                                                className="w-full border border-slate-200 rounded-lg px-3 py-2.5 text-sm focus:border-sky-500 focus:outline-none" />
                                        </div>
                                    </div>
                                </div>
                            )}

                            {/* ============ ADDITIONAL TAB ============ */}
                            {
                                activeTab === 'additional' && (
                                    <div className="space-y-6">
                                        <div className="space-y-1">
                                            <label className="text-xs font-semibold text-slate-500">صحة البيانات</label>
                                            <Select
                                                value={dataQuality}
                                                onChange={setDataQuality}
                                                placeholder="غير محدد"
                                                ariaLabel="صحة البيانات"
                                                className="w-full"
                                                options={[
                                                    { value: '', label: 'غير محدد' },
                                                    { value: 'correct', label: '✅ صحيحة' },
                                                    { value: 'incorrect', label: '❌ خاطئة' },
                                                    { value: 'needs_edit', label: '✏️ للتعديل' },
                                                ]}
                                            />
                                        </div>

                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                            <div className="space-y-1">
                                                <label className="text-xs font-semibold text-slate-500 flex items-center gap-1">
                                                    مهنة الزبون
                                                    {occupationLocked && <Lock className="w-2.5 h-2.5 text-amber-500" />}
                                                </label>
                                                <Select
                                                    value={occupation}
                                                    onChange={setOccupation}
                                                    disabled={occupationLocked}
                                                    placeholder="اختر المهنة"
                                                    ariaLabel="مهنة الزبون"
                                                    className="w-full"
                                                    options={[{ value: '', label: 'اختر المهنة' }, ...occupationOptions.map((option) => ({ value: option, label: option }))]}
                                                />
                                            </div>
                                            <div className="space-y-1">
                                                <label className="text-xs font-semibold text-slate-500">مهنة الزوج / الزوجة</label>
                                                <Select
                                                    value={spouseOccupation}
                                                    onChange={setSpouseOccupation}
                                                    placeholder="اختر المهنة"
                                                    ariaLabel="مهنة الزوج/الزوجة"
                                                    className="w-full"
                                                    options={[{ value: '', label: 'اختر المهنة' }, ...occupationOptions.map((option) => ({ value: option, label: option }))]}
                                                />
                                            </div>
                                        </div>
                                        <div className="space-y-1">
                                            <label className="text-xs font-semibold text-slate-500">مصدر المياه</label>
                                            <Select
                                                value={waterSource}
                                                onChange={setWaterSource}
                                                placeholder="اختر مصدر المياه"
                                                ariaLabel="مصدر المياه"
                                                className="w-full"
                                                options={[{ value: '', label: 'اختر مصدر المياه' }, ...waterSourceOptions.map((option) => ({ value: option, label: option }))]}
                                            />
                                        </div>
                                        <div className="space-y-2">
                                            <label className="text-xs font-semibold text-slate-500">ملاحظات إضافية (محرر نصي)</label>
                                            <div className="quill-wrapper rounded-xl overflow-hidden border border-slate-200">
                                                <ReactQuill
                                                    theme="snow"
                                                    value={notes}
                                                    onChange={(value, _delta, source) => {
                                                        if (source === 'user') notesEditedRef.current = true;
                                                        setNotes(value);
                                                    }}
                                                    placeholder="اكتب ملاحظات مفصلة عن الزبون هنا..."
                                                    className="h-48"
                                                />
                                            </div>
                                            <style>{`
                                            .quill-wrapper .ql-toolbar { border:none; border-bottom: 1px solid #e2e8f0; background: #f8fafc; }
                                            .quill-wrapper .ql-container { border:none; font-family: inherit; font-size: 0.875rem; }
                                            .quill-wrapper .ql-editor { min-height: 150px; text-align: right; direction: rtl; }
                                            .quill-wrapper .ql-editor.ql-blank::before { left: auto; right: 15px; text-align: right; font-style: normal; font-family: inherit; }
                                        `}</style>
                                        </div>
                                    </div>
                                )
                            }

                        </div >
        </Modal>
    );
}
