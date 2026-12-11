import { type SyntheticEvent, useId, useState } from 'react';

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'] as const;

/** What you "say" on a text call: type and send, use the keypad, or hang up. */
export function Composer(props: {
  readonly prompt: string;
  readonly placeholder: string;
  readonly onSay: (text: string) => Promise<void>;
  readonly onPress: (digits: string) => Promise<void>;
  readonly onHangUp: () => Promise<void>;
}) {
  const inputId = useId();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [keypad, setKeypad] = useState(false);
  const [digits, setDigits] = useState('');

  const submit = async (event: SyntheticEvent) => {
    event.preventDefault();
    const words = text.trim();
    if (words === '' || busy) return;
    setBusy(true);
    try {
      await props.onSay(words);
      setText('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="composer" onSubmit={(event) => void submit(event)}>
      <label htmlFor={inputId} className="composer__label">
        {props.prompt}
      </label>
      <div className="composer__row">
        <textarea
          id={inputId}
          rows={2}
          value={text}
          placeholder={props.placeholder}
          maxLength={500}
          onChange={(event) => {
            setText(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <button type="submit" className="button button--primary" disabled={busy || text.trim() === ''}>
          Say it
        </button>
      </div>
      <div className="composer__row composer__row--tools">
        <button
          type="button"
          className="button"
          aria-expanded={keypad}
          onClick={() => {
            setKeypad(!keypad);
          }}
        >
          Keypad
        </button>
        <button
          type="button"
          className="button button--danger"
          onClick={() => {
            void props.onHangUp();
          }}
        >
          Hang up
        </button>
      </div>
      {keypad && (
        <fieldset className="keypad">
          <legend>
            Keypad <output aria-live="polite">{digits}</output>
          </legend>
          {KEYS.map((key) => (
            <button
              key={key}
              type="button"
              className="keypad__key"
              onClick={() => {
                setDigits(digits + key);
                void props.onPress(key);
              }}
            >
              {key}
            </button>
          ))}
        </fieldset>
      )}
    </form>
  );
}
