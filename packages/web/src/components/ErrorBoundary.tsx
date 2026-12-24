import { Component, type ErrorInfo, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { AlertOctagon, RefreshCw } from './ui/icons';
import Button from './ui/Button';

interface Props {
    children: ReactNode;
}

interface BoundaryProps extends Props {
    onHome: () => void;
    /** The current address; moving to another one clears a shown error. */
    address: string;
}

interface State {
    hasError: boolean;
    reference: string | null;
    copyStatus: 'idle' | 'copied' | 'failed';
}

const initialState: State = {
    hasError: false,
    reference: null,
    copyStatus: 'idle',
};

// Use the reference attached to this API error, using the server's ID format.
function errorReference(error: unknown): string | null {
    if (!(error instanceof Error)) return null;
    const { requestId, status } = error as Error & { requestId?: unknown; status?: unknown };
    return typeof status === 'number' && status >= 500
        && typeof requestId === 'string' && /^[A-Za-z0-9._-]{8,64}$/.test(requestId)
        ? requestId
        : null;
}

class RecoveryBoundary extends Component<BoundaryProps, State> {
    public state: State = initialState;

    public static getDerivedStateFromError(error: unknown): State {
        return { hasError: true, reference: errorReference(error), copyStatus: 'idle' };
    }

    public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
        console.error('Uncaught rendering error:', error, errorInfo);
    }

    // Clears the error only. Keying the boundary by address instead would rebuild
    // healthy pages, and lose their state, whenever they write to the URL.
    public componentDidUpdate(prevProps: BoundaryProps, prevState: State) {
        if (prevState.hasError && this.state.hasError && prevProps.address !== this.props.address) {
            this.retry();
        }
    }

    private retry = () => {
        this.setState(initialState);
    };

    private goHome = () => {
        this.retry();
        this.props.onHome();
    };

    private copyReport = async () => {
        const reference = this.state.reference;
        if (!reference) return;
        try {
            await navigator.clipboard.writeText(`تعذّر عرض هذه الصفحة\nرقم المرجع: ${reference}`);
            this.setState({ copyStatus: 'copied' });
        } catch {
            this.setState({ copyStatus: 'failed' });
        }
    };

    public render() {
        if (!this.state.hasError) return this.props.children;
        return (
            <section role="alert" className="min-h-full flex flex-col items-center justify-center bg-slate-50 p-6 font-sans" dir="rtl">
                <div className="bg-white p-8 rounded-2xl shadow-sm max-w-md w-full text-center border border-slate-200">
                    <div className="w-16 h-16 bg-amber-100 rounded-full flex items-center justify-center mx-auto mb-4">
                        <AlertOctagon className="w-8 h-8 text-amber-700" />
                    </div>
                    <h1 className="text-lg font-bold text-slate-800 mb-2">تعذّر عرض هذه الصفحة</h1>
                    <p className="text-slate-600 text-sm mb-6 leading-relaxed">
                        حاول فتح الصفحة مجدداً. إذا كنت تسجّل بيانات، تحقق من حالة الحفظ قبل إعادة الإرسال. قد تحتاج إلى إعادة إدخال البيانات غير المحفوظة.
                    </p>
                    <div className="flex flex-col gap-3">
                        <Button size="lg" fullWidth icon={RefreshCw} onClick={this.retry}>إعادة المحاولة</Button>
                        <Button variant="secondary" size="lg" fullWidth onClick={this.goHome}>العودة للرئيسية</Button>
                        {this.state.reference && (
                            <div className="border-t border-slate-200 pt-4 space-y-3">
                                <p className="text-sm text-slate-600">رقم المرجع <bdi className="font-mono">{this.state.reference}</bdi></p>
                                <Button variant="ghost" fullWidth onClick={this.copyReport}>نسخ تفاصيل البلاغ</Button>
                                <p role="status" className="text-xs text-slate-600">
                                    {this.state.copyStatus === 'copied' && 'تم نسخ تفاصيل البلاغ.'}
                                    {this.state.copyStatus === 'failed' && 'تعذّر النسخ. يمكنك نسخ رقم المرجع الظاهر.'}
                                </p>
                            </div>
                        )}
                    </div>
                </div>
            </section>
        );
    }
}

export function ErrorBoundary({ children }: Props) {
    const location = useLocation();
    const navigate = useNavigate();
    return (
        <RecoveryBoundary address={location.pathname + location.search} onHome={() => navigate('/')}>
            {children}
        </RecoveryBoundary>
    );
}
