import type WebSocket from 'ws';

export type SessionStatus = 'PENDING' | 'CONNECTED' | 'ENDED' | 'EXPIRED';

export interface SupportSession {
  session_id: string;
  code: string;
  proxy_token: string;
  customer_id?: string;
  customer_name?: string;
  customer_phone?: string;
  admin_id: string;
  status: SessionStatus;
  router_ip?: string;
  duration_minutes: number;
  created_at: Date;
  code_expires_at: Date;
  connected_at?: Date;
  session_expires_at?: Date;
  ended_at?: Date;
  ws?: WebSocket;
  last_pong_at?: number;
}

export interface HttpRequestMessage {
  type: 'HTTP_REQUEST';
  req_id: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body_base64: string;
}

export interface HttpResponseMessage {
  type: 'HTTP_RESPONSE';
  req_id: string;
  status: number;
  headers: Record<string, string | string[]>;
  body_base64: string;
}

export interface HttpErrorMessage {
  type: 'HTTP_ERROR';
  req_id: string;
  message: string;
}

export interface SessionStartedMessage {
  type: 'SESSION_STARTED';
  session_id: string;
  expires_at: string;
}

export interface SessionExtendedMessage {
  type: 'SESSION_EXTENDED';
  expires_at: string;
}

export interface SessionEndedMessage {
  type: 'SESSION_ENDED';
  reason: 'ADMIN_ENDED' | 'TIMEOUT' | 'DISCONNECTED';
}

export type ServerToDeviceMessage =
  | HttpRequestMessage
  | SessionStartedMessage
  | SessionExtendedMessage
  | SessionEndedMessage;

export type DeviceToServerMessage = HttpResponseMessage | HttpErrorMessage;

export interface PendingProxyRequest {
  resolve: (msg: HttpResponseMessage) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}
