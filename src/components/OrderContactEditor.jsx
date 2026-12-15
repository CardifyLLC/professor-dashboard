import { useEffect, useRef, useState } from 'react';
import { Check, Pencil, X } from 'lucide-react';
import { getAdminAuthHeaders } from '../services/supabaseClient';
import { orderContactFields, requestOrderContactSave } from '../services/orderContact.mjs';

function ContactDialog({ original, onDismiss, onSaved }) {
    const dialog = useRef(null);
    const saving = useRef(false);
    const [draft, setDraft] = useState(() => orderContactFields(original));
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');

    useEffect(() => {
        const element = dialog.current;
        element.showModal();
        return () => element.close();
    }, []);

    async function submit(event) {
        event.preventDefault();
        if (saving.current) return;
        saving.current = true;
        setBusy(true);
        setError('');
        let updated;
        try {
            updated = await requestOrderContactSave(original, draft, getAdminAuthHeaders);
        } catch (err) {
            setError(err.message);
            return;
        } finally {
            saving.current = false;
            setBusy(false);
        }
        if (updated) onSaved(updated);
        else onDismiss();
    }

    function field(name, label, options = {}) {
        return (
            <label className={options.wide ? 'contact-wide' : ''}>
                {label}
                <input
                    name={name}
                    type={name === 'customer_email' ? 'email' : 'text'}
                    maxLength={name === 'country' ? 2 : 254}
                    placeholder={options.placeholder}
                    value={draft[name]}
                    onChange={event => {
                        const value = event.target.value;
                        setDraft(current => ({ ...current, [name]: value }));
                        setError('');
                    }}
                />
            </label>
        );
    }

    return (
        <dialog ref={dialog} className="order-contact-dialog" aria-labelledby="contact-dialog-title"
            onCancel={event => { event.preventDefault(); if (!saving.current) onDismiss(); }}>
            <form onSubmit={submit} autoComplete="off">
                <header>
                    <div>
                        <small>Order #{original.id.slice(0, 8)}</small>
                        <h2 id="contact-dialog-title">Edit order details</h2>
                    </div>
                    <button type="button" className="close-btn" aria-label="Close editor" disabled={busy} onClick={onDismiss}>
                        <X size={21} />
                    </button>
                </header>
                <fieldset disabled={busy}>
                    {field('customer_name', 'Customer name')}
                    {field('customer_email', 'Email address')}
                    <h3 className="contact-wide">Shipping address</h3>
                    {field('line1', 'Street address', { wide: true })}
                    {field('line2', 'Apartment, suite or unit (optional)', { wide: true })}
                    {field('city', 'City')}
                    {field('state', 'State or province')}
                    {field('postal_code', 'ZIP or postal code')}
                    {field('country', 'Country code', { placeholder: 'US, CA, GB…' })}
                    <p className="contact-wide">
                        Changes apply to this order only. Check the email before sending future updates.
                        Shipping costs, existing labels and PDFs stay as they are.
                    </p>
                </fieldset>
                <footer>
                    {error && <p role="alert">{error}</p>}
                    <button type="button" disabled={busy} onClick={onDismiss}>Cancel</button>
                    <button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save changes'}</button>
                </footer>
            </form>
        </dialog>
    );
}

export default function OrderContactEditor({ order, onOrderUpdated }) {
    const [original, setOriginal] = useState(null);
    const [saved, setSaved] = useState(false);
    return (
        <>
            <div className="order-contact-heading">
                <h3>Customer Information</h3>
                <button type="button" aria-haspopup="dialog" onClick={() => { setSaved(false); setOriginal(order); }}>
                    <Pencil size={14} /> Edit details
                </button>
            </div>
            {saved && <p className="order-contact-success" role="status"><Check size={16} /> Order details saved</p>}
            {original && (
                <ContactDialog original={original} onDismiss={() => setOriginal(null)} onSaved={updated => {
                    setOriginal(null);
                    setSaved(true);
                    onOrderUpdated(updated);
                }} />
            )}
        </>
    );
}
