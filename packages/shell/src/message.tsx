import type { UIMessage } from "ai";
import type { HTMLAttributes } from "react";

export type MessageProps = HTMLAttributes<HTMLDivElement> & { from: UIMessage["role"] };

export const Message = ({ className = "", from, ...props }: MessageProps) => (
  <div className={`message ${from === "user" ? "is-user" : "is-assistant"} ${className}`} {...props} />
);

export type MessageContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageContent = ({ children, className = "", ...props }: MessageContentProps) => (
  <div className={`message-content ${className}`} {...props}>
    {children}
  </div>
);
