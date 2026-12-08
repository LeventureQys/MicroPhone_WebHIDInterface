import { RegisterAccessError } from '../../device/register-access';
import type { TransportError } from '../../device/transport';
import { t } from '../../i18n';

export function registerActionError(error: unknown): string {
  if (error instanceof RegisterAccessError) return t(`register.error.${error.reason}`);
  const transport = (error as { transportError?: TransportError } | null)?.transportError;
  if (transport?.kind === 'timeout') return t('register.error.timeout');
  if (transport?.ack !== undefined) {
    return t('register.error.ack', { code: transport.ack.toString(16).toUpperCase().padStart(4, '0') });
  }
  return t('register.error.unconfirmed');
}
