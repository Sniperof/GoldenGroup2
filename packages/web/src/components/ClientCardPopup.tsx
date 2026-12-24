import ContextClientCard from './ContextClientCard';
import { motion, AnimatePresence } from 'framer-motion';
import { X } from './ui/icons';
import IconButton from './ui/IconButton';

interface Props {
    clientId: number;
    onClose: () => void;
}

export default function ClientCardPopup({ clientId, onClose }: Props) {
    return (
        <AnimatePresence>
            <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4 gg-modal-backdrop-in" onClick={onClose}>
                {/* Enter via CSS keyframes (index.css) — see ui/Modal.tsx. */}
                <motion.div
                    initial={false}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.96, y: 12 }}
                    className="w-full max-w-4xl max-h-[90vh] overflow-y-auto rounded-2xl bg-white shadow-2xl gg-modal-panel-in"
                    onClick={(e) => e.stopPropagation()}
                    dir="rtl"
                >
                    <div className="flex items-start justify-between border-b border-slate-100 bg-slate-50 px-5 py-4">
                        <div>
                            <h3 className="text-base font-bold text-slate-800">بطاقة الزبون</h3>
                        </div>
                        <IconButton icon={X} label="إغلاق" onClick={onClose} />
                    </div>

                    <ContextClientCard path={`/clients/${clientId}/snapshot`} />
                </motion.div>
            </div>
        </AnimatePresence>
    );
}
