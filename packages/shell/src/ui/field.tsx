import {
  cloneElement,
  type InputHTMLAttributes,
  type ReactElement,
  type ReactNode,
  type TextareaHTMLAttributes,
  useId,
} from "react";
import { Icon } from "./icon";
import { cx } from "./state.ts";

/** What Field wires into its one control. Input, Textarea and Select take these props. */
export type FieldControlProps = {
  id?: string | undefined;
  invalid?: boolean | undefined;
  /** Native `required` on Input and Textarea, `aria-required` on Select. */
  required?: boolean | undefined;
  "aria-describedby"?: string | undefined;
};

export type InputProps = InputHTMLAttributes<HTMLInputElement> & FieldControlProps;

export function Input({ invalid, className, ...props }: InputProps) {
  return <input className={cx("ag-input", className)} aria-invalid={invalid || undefined} {...props} />;
}

export type TextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement> & FieldControlProps;

export function Textarea({ invalid, className, rows = 3, ...props }: TextareaProps) {
  return (
    <textarea
      className={cx("ag-input ag-textarea", className)}
      rows={rows}
      aria-invalid={invalid || undefined}
      {...props}
    />
  );
}

type ChoiceProps = Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & {
  label: ReactNode;
  description?: ReactNode;
};

function Choice({ label, description, className, control, ...props }: ChoiceProps & { control: "check" | "switch" }) {
  return (
    <label className={cx("ag-choice", className)}>
      <input
        type="checkbox"
        role={control === "switch" ? "switch" : undefined}
        className={`ag-${control}`}
        {...props}
      />
      <span className="ag-choice-text">
        <span>{label}</span>
        {description ? <span className="ag-hint">{description}</span> : null}
      </span>
    </label>
  );
}

export type CheckboxProps = ChoiceProps;
export const Checkbox = (props: CheckboxProps) => <Choice {...props} control="check" />;

/** A setting that applies the moment it flips. */
export type SwitchProps = ChoiceProps;
export const Switch = (props: SwitchProps) => <Choice {...props} control="switch" />;

export type FieldProps = {
  label: ReactNode;
  hint?: ReactNode;
  /** Replaces the hint and marks the control invalid. */
  error?: ReactNode;
  required?: boolean;
  className?: string;
  children: ReactElement<FieldControlProps>;
};

/**
 * Label, hint and error around one control. Wires `id`, `aria-describedby`, `invalid` and `required` into its
 * child, keeping what the child already set. An error replaces the hint.
 */
export function Field({ label, hint, error, required, className, children }: FieldProps) {
  const base = useId();
  const own = children.props;
  const controlId = own.id ?? base;
  const messageId = error ? `${base}-error` : hint ? `${base}-hint` : undefined;
  const isRequired = Boolean(required || own.required);
  return (
    <div className={cx("ag-field", className)}>
      <label className="ag-field-label" htmlFor={controlId}>
        {label}
        {isRequired ? <span className="ag-hint"> (obligatorio)</span> : null}
      </label>
      {cloneElement(children, {
        id: controlId,
        "aria-describedby": [own["aria-describedby"], messageId].filter(Boolean).join(" ") || undefined,
        invalid: Boolean(error) || own.invalid,
        required: isRequired || undefined,
      })}
      {error ? (
        <p className="ag-error" id={messageId}>
          <Icon name="circle-alert" size={14} />
          {error}
        </p>
      ) : hint ? (
        <p className="ag-hint" id={messageId}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}
