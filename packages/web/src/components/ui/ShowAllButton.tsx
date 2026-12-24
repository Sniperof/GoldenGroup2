import Button from './Button';
import { PREVIEW_ROWS } from '../../lib/previewRows';

interface Props {
  total: number;
  showAll: boolean;
  onToggle: () => void;
}

/** Opens or closes a table cut by previewRows; nothing when all rows fit. */
export function ShowAllButton({ total, showAll, onToggle }: Props) {
  if (total <= PREVIEW_ROWS) return null;
  return (
    <Button variant="ghost" size="sm" aria-expanded={showAll} onClick={onToggle}>
      {showAll ? 'عرض أقل' : `عرض الكل (${total})`}
    </Button>
  );
}

export default ShowAllButton;
