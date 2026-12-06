import {useT} from '../../i18n';
import type {PermissionKind} from '../../services/desktopPermissionGate';
import Button from '../../ui/Button';

export function DesktopPermissionAction({kind, granted, disabled, onClick}: {
  kind: PermissionKind; granted: boolean; disabled?: boolean; onClick: () => void;
}) {
  const t = useT();
  const label = t(granted ? 'desktopAccess.enabled' : 'desktopAccess.configure');
  return <Button
    className={granted ? 'desktop-permission-action is-granted' : 'desktop-permission-action'}
    variant={granted ? 'ghost' : 'solid'}
    disabled={granted || disabled}
    aria-label={t('desktopAccess.actionLabel', {permission: t(kind === 'access' ? 'desktopAccess.title' : 'desktopAccess.' + kind), action: label})}
    onClick={onClick}
  >{label}</Button>;
}
