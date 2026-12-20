import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {useT} from '../../i18n';
import {permissionRequestSnapshot} from '../../services/desktopPermissionGate';
import {useGameWindowActive} from '../../services/minecraftClient';
import Button from '../../ui/Button';
import Icon from '../../ui/Icon';
import MinecraftCompanion from './MinecraftCompanion';
import '../../styles/plugin-library.css';

export default function MinecraftChatActivity() {
 const t = useT();
 const sharing = useGameWindowActive();
 const [open, setOpen] = useState(false);
 const trigger = useRef<HTMLButtonElement>(null);
 const panel = useRef<HTMLDivElement>(null);

 function close() {
  setOpen(false);
  trigger.current?.focus();
 }

 useEffect(() => {
  if (!open) return;
  const outside = (event: PointerEvent) => {
   if (permissionRequestSnapshot()) return;
   if (event.target instanceof Node && !panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) close();
  };
  const escape = (event: KeyboardEvent) => {
   if (permissionRequestSnapshot() || panel.current?.querySelector('.sel[data-open]')) return;
   if (event.key === 'Escape') {event.preventDefault(); event.stopPropagation(); close();}
  };
  document.addEventListener('pointerdown', outside, true);
  window.addEventListener('keydown', escape, true);
  return () => {
   document.removeEventListener('pointerdown', outside, true);
   window.removeEventListener('keydown', escape, true);
  };
 }, [open]);

 useLayoutEffect(() => {
  const box = panel.current, button = trigger.current;
  if (!open || !box || !button) return;
  const place = () => {
   const rail = button.getBoundingClientRect();
   const stage = button.closest('.chat-page')?.getBoundingClientRect();
   const top = stage?.top ?? 0, bottom = stage?.bottom ?? innerHeight;
   box.style.maxHeight = `${Math.max(120, bottom - top - 24)}px`;
   box.style.width = `${Math.min(360, Math.max(180, (stage?.width ?? innerWidth) / 2 - 92))}px`;
   box.style.right = `${innerWidth - rail.left + 12}px`;
   box.style.top = `${Math.max(top + 12, Math.min(rail.top + (rail.height - box.offsetHeight) / 2, bottom - box.offsetHeight - 12))}px`;
  };
  place(); box.focus();
  const observer = new ResizeObserver(place);
  observer.observe(box);
  window.addEventListener('resize', place);
  return () => {observer.disconnect(); window.removeEventListener('resize', place);};
 }, [open]);

 const title = t('minecraft.title');
 return <>
  <Button className={`tb tb-game tip${open || sharing ? ' is-active' : ''}`} aria-label={title} data-tip={title}
    aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? 'chat-game-activity' : undefined}
    onClick={event => {trigger.current = event.currentTarget; setOpen(!open);}}><Icon name="gamepad"/></Button>
  {open && createPortal(<div id="chat-game-activity" ref={panel} className="chat-game-activity"
    role="dialog" aria-label={title} tabIndex={-1}>
    <MinecraftCompanion mode="activity" onDismiss={close}/>
  </div>, document.body)}
 </>;
}
