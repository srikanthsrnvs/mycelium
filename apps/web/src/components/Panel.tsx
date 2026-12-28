import { useEffect, useId, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

export function Panel({ title, children, onClose }: {
  title: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      className="panel"
      onCancel={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="panel-content">
        <header>
          <h2 id={titleId}>{title}</h2>
          <button type="button" aria-label="Close" className="close-panel" onClick={onClose}>
            <X size={19} strokeWidth={1.6} />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}
