import { useState, type FormEvent, type ReactNode } from 'react';
import { ErrorNote, Modal } from '../../client/components';
export const poolAdminPath = '/admin/openai-gateway';
export const fieldText = (form: FormData, field: string) => String(form.get(field) ?? '').trim();
export const optionalNumber = (form: FormData, field: string) =>
  fieldText(form, field) === '' ? null : Number(fieldText(form, field));

export function EditDialog({
  title,
  close,
  save,
  saved,
  children,
  submitLabel = '保存',
}: {
  title: string;
  close: () => void;
  save: (form: FormData) => Promise<unknown>;
  saved: () => void;
  children: ReactNode;
  submitLabel?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await save(form);
      saved();
      close();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title={title}
      className="gateway-pool-dialog"
      close={() => {
        if (!busy) close();
      }}
    >
      <form onSubmit={submit}>
        <fieldset className="gateway-pool-fields" disabled={busy}>
          {children}
        </fieldset>
        <ErrorNote text={error} />
        <div className="modal-actions">
          <button type="button" className="button" onClick={close} disabled={busy}>
            取消
          </button>
          <button className="button primary" disabled={busy}>
            {busy ? '保存中…' : submitLabel}
          </button>
        </div>
      </form>
    </Modal>
  );
}
