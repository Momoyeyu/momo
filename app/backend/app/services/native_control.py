"""Existing-application control; one coordinator, explicit application grants."""
import threading
import math
import time
import uuid
from dataclasses import dataclass
from .coordinator import runtime
from .desktop_steps import DesktopAccess, LIFETIME, RecentSteps, ReviewHold
from .run_context import current_run
from . import vision, activities
from .app_permissions import is_browser, permissions, read_system_permissions, require_system_permissions
from . import activity_lifecycle, game_window, window_input
from ..core import state
from ..core.plugin_host import HostError

WINDOW_VIEWS = ('status', 'overview', 'changes', 'region', 'window')
LIVE_HANDOFF = frozenset({
    'REVOKED', 'TARGET_NOT_FOREGROUND', 'TARGET_WINDOW_NOT_FOCUSED', 'TARGET_HIDDEN', 'TARGET_GONE',
    'APP_IDENTITY_CHANGED', 'TARGET_DENIED', 'SCREEN_PERMISSION_REQUIRED', 'INPUT_PERMISSION_REQUIRED',
})


class StalePointer(HostError):
    """Only the local dispatcher can attest a rejected, never posted click or scroll."""


def observation_command(args, *, game=None):
    """Translate only declared observation arguments, never helper or grant fields."""
    if game and "view" not in args:
        args = {"view": "overview", **args}
    view = args.get('view', 'window')
    if view == 'ready':
        if set(args) != {'view'} or not game or 'game.move' not in game['permissions']:
            raise ValueError('Invalid observation request')
        return {'action': 'observe', 'view': 'overview', 'waitForGame': True}
    keys = {'view'}
    if view in ('changes', 'region'):
        keys.add('version')
        if type(args.get('version')) is not int or args['version'] < 1:
            raise ValueError('Observation mapping unavailable')
    if 'waitMs' in args:
        if game or view != 'changes' or type(args['waitMs']) is not int or not 50 <= args['waitMs'] <= 1000:
            raise ValueError('Invalid observation request')
        keys.add('waitMs')
    if view == 'region':
        for key in ('x', 'y', 'width', 'height'):
            keys.add(key)
            minimum = 0 if key in ('x', 'y') else 1
            if type(args.get(key)) is not int or not minimum <= args[key] <= 1536:
                raise ValueError('Invalid observation coordinate')
    if view in ('locate', 'control'):
        if game:
            raise ValueError('Invalid observation request')
        if set(args) != {'view', 'query'}:
            raise ValueError('Invalid observation request')
        return {'action':'observe', 'view':view, 'query':window_input.label_query(args['query'])}
    if view not in WINDOW_VIEWS or set(args) - keys:
        raise ValueError('Invalid observation request')
    return {'action': 'observe', **args}


def _window_status(result,can_interact):
    """No raw AX strings, accessibility values, paths or labels enter the receipt."""
    status = {key:result[key] for key in ('windowId','ownerPid','bounds','version','observedAt') if key in result}
    status.update(view='status',pixelsFollow=False)
    if type(result.get('appFrontmost')) is bool:
        status['appFrontmost'] = result['appFrontmost']
    if can_interact and result.get('focusStatus') in ('background','unavailable','unverified','observed'):
        status['focusStatus'] = result['focusStatus']
    if (can_interact and status.get('appFrontmost') and result.get('windowFocused') is True
            and status.get('focusStatus') not in ('background','unavailable')):
        status['windowFocused'] = True
        if result.get('selectable') is True:
            status['selectable'] = True
        focus = result.get('focus')
        roles = ('AXButton','AXCheckBox','AXRadioButton','AXPopUpButton','AXSlider')
        if isinstance(focus,dict) and focus.get('role') in roles:
            status['focus'] = {'role':focus['role']}
            for key in ('checked','enabled'):
                if type(focus.get(key)) is bool:status['focus'][key] = focus[key]
    return status


def _source_rect(observed):
    """Actual source-pixel coverage, independent of the model's image size."""
    w,h = observed.get('sourceWidth'),observed.get('sourceHeight')
    if type(w) is not int or type(h) is not int or min(w,h)<=0 or w*h>vision.MAX_PIXELS:
        raise ValueError('Observation mapping unavailable')
    rect = observed.get('sourceRect')
    if rect is None:
        return 0,0,w,h
    if (not isinstance(rect,dict) or set(rect) != {"x","y","width","height"}
            or any(type(rect.get(k)) is not int for k in ('x','y','width','height'))):
        raise ValueError('Observation mapping unavailable')
    x,y,rw,rh = rect['x'],rect['y'],rect['width'],rect['height']
    if min(x,y)<0 or min(rw,rh)<=0 or x+rw>w or y+rh>h:
        raise ValueError('Observation mapping unavailable')
    return x,y,rw,rh


def _check_readback(result, target, previous_version, view):
    """A post-input read cannot reuse the version it just consumed."""
    if type(result.get('version')) is not int or result['version'] <= previous_version:
        raise ValueError('Observation mapping unavailable')
    for key in ('windowId', 'ownerPid'):
        if key in result and (type(result[key]) is not int or result[key] != target[key]):
            raise ValueError('Observation mapping unavailable')
    if view == 'overview' and (result.get('view') != view or
            _source_rect(result) != (0, 0, result['sourceWidth'], result['sourceHeight'])):
        raise ValueError('Observation mapping unavailable')


def _validate_box(result, key):
    box = result.get(key)
    if not isinstance(box, dict):
        raise ValueError("Observation mapping unavailable")
    left,top,width,height = _source_rect(result)
    x,y,w,h = _source_rect({**result, "sourceRect":box})
    if x < left or y < top or x+w > left+width or y+h > top+height:
        raise ValueError("Observation mapping unavailable")


def _locate_receipt(result):
    """Specify only a label's presence and geometry. OCR text stays with the helper."""
    match = result.get("match")
    if result.get("view") != "locate" or match not in ("unique", "missing", "ambiguous", "unavailable"):
        raise ValueError("Observation mapping unavailable")
    if match != "unique":
        # No input, version or baseline may be derived from a negative search.
        return {"view":"locate", "match":match, "pixelsFollow":False}
    allowed = ("view","match","version","observedAt","windowId","ownerPid","bounds","sourceWidth",
               "sourceHeight","sourceRect","labelRect","data")
    source = {key:result[key] for key in allowed if key in result}
    source.setdefault("sourceRect", None)
    if not source.get("data"):
        raise ValueError("Observation mapping unavailable")
    _validate_box(source, "labelRect")
    return source


def _map_label(observed, label, image_width, image_height):
    """Round outwards in the same image-pixel space used by click and region."""
    left,top,width,height = _source_rect(observed)
    x,y = label["x"]-left, label["y"]-top
    x0,y0 = x*image_width//width, y*image_height//height
    x1 = ((x+label["width"])*image_width+width-1)//width
    y1 = ((y+label["height"])*image_height+height-1)//height
    return {"x":x0,"y":y0,"width":x1-x0,"height":y1-y0}


@dataclass(frozen=True, eq=False, repr=False)
class _TurnWindow:
    """Local evidence for retiring one binding. Never placed in the model result."""
    run_id: str
    generation: int
    binding_id: str
    lease: str
    host: object
    epoch: int
    visit: object


class NativeControl:
    def __init__(self):
        self.lock=threading.RLock()
        # Serialize captures and model actions without delaying stop/revocation.
        self.operation=threading.RLock()
        self.target=None
        self.grant=None
        self.generation=0
        self.plugin='computer'
        self.stop_unconfirmed=False
        self.stopping=False
        self.session_id=None
        self.observation=None
        self.projection=None
        self.baseline=None
        self.window_views=False
        self.can_locate=False
        self.can_control=False
        self.can_point=False
        self.can_guide=False
        self.can_guide_path=False
        self.can_pointer=False
        self.can_horizontal_scroll=False
        self.can_select=False
        self.can_traverse=False
        self.selection_run=None
        self.live_window=False
        self.change_wait=False
        self.live_read=None
        self.text_only=False
        self.purpose=None
        self.game_tickets={}
        self.game_owner=None
        self.blocked_run=None
        self.desktop_run=None
        self.turn_window=None
        self.handoff_run=None
        self.desktop_visit=None
        self.desktop_access: DesktopAccess | None = None
        self.recent_steps: RecentSteps | None = None
        self.review_hold: ReviewHold | None = None

    @property
    def last_input(self):
        steps = self.recent_steps
        if steps and steps.last.state != "handed_back":
            return steps.last
        return None

    @staticmethod
    def current_visit():
        from .computer import computer
        with computer.lock:
            return computer.visit

    def end_visit(self, accepted):
        """Retire an in-flight window request when the player's desktop choice changes."""
        with self.lock:
            if self.current_visit() is not accepted:
                return
            if self.recent_steps and self.recent_steps.visit is not accepted:
                self.recent_steps = None
            if self.review_hold and self.review_hold.visit is not accepted:
                self.review_hold = None
            if not self.target or self.purpose or self.desktop_visit is accepted:
                return
            if self.desktop_run:
                self.handoff_run = self.desktop_run
            generation = self.generation
        self.stop('desktop-mode', desktop_generation=generation)

    def handed_back(self, run_id=None):
        """Physical takeover or a final-step review retires this turn's tools."""
        rid = run_id or current_run.get()
        with self.lock:
            return bool(rid and self.handoff_run == rid)

    def interrupt_desktop(self, run_id, *, expected_generation=None):
        """Retire the exact local reply's binding, even during subtitle playback."""
        if not run_id or not runtime.can_interrupt_local_reply(run_id):
            return
        with self.lock:
            if expected_generation is not None and expected_generation != self.generation:
                return
            if self.turn_window and (self.turn_window.run_id != run_id or not self._owns_turn_window(self.turn_window)):
                return
            if self.purpose or not runtime.can_interrupt_local_reply(run_id):
                return
            self.handoff_run = run_id
            if self.recent_steps and self.recent_steps.run_id == run_id:
                self.recent_steps.handed_back = True
                self.recent_steps.interrupted = True
            if not self.target or self.desktop_run != run_id:
                return
            generation = self.generation
        # The request thread may still be waiting for native.action. stop
        # must not take the operation lock or wait for that response first.
        self.stop('desktop-handoff', desktop_generation=generation)

    def recent_input(self):
        """Consult the last local task without restoring any grant or observation."""
        with self.lock:
            steps = self.recent_steps
            run = current_run.get()
            if (not steps or steps.run_id == run or self.stopping or self.stop_unconfirmed
                    or self.purpose or not runtime.owns_local_run(run)):
                return None
            now = time.monotonic()
            if (not 0 <= now - steps.last.dispatched <= LIFETIME
                    or steps.visit is not self.current_visit() or steps.access != DesktopAccess.current(runtime)
                    or steps.access.lease != runtime.active_meeting_id()
                    or self.fingerprint != vision.fingerprint(state.load()['settings']['llm'])):
                self.recent_steps = None
                return None
            try:
                self.gate(allow_text=True)
                permissions.before_action({'bundleId': steps.bundle}, steps.policy_version, plugin=self.plugin)
            except ValueError:
                return None
            page = steps.snapshot(now)
            # The authenticated transcript can settle an interrupt after the
            # stream has emptied its ticket and this window was already released.
            # _handoff additionally requires an interrupted, adjacent run.
            if self.last_input and not self.target:
                page["lastDesktopInput"] = self.last_input.summary()
            return steps.run_id, page

    def _forget_steps(self, *, preserve_check):
        steps = self.recent_steps
        if not preserve_check:
            self.review_hold = None
        elif steps and steps.requires_check():
            self.review_hold = ReviewHold(steps.access, steps.visit, steps.policy_version, steps.last.dispatched)
        self.recent_steps = None

    def requires_review(self):
        """A model cannot clear uncertainty by releasing and requesting a window again."""
        with self.lock:
            if self.review_hold:
                if self.review_hold.active(DesktopAccess.current(runtime), self.current_visit(),
                                           permissions.version, time.monotonic()):
                    return True
                self.review_hold = None
            steps = self.recent_steps
            if not steps or not steps.requires_check():
                return False
            if steps.run_id == current_run.get():
                # A version pending delivery still fails the usual pending
                # check. If a different read displaced it, stop further input.
                return not (steps.last.awaiting_delivery and self.observation
                            and self.observation.get("readbackStep") is steps.last)
            return self.recent_input() is not None

    def pending_readback(self):
        with self.lock:
            return bool(self.recent_steps and self.recent_steps.run_id == current_run.get()
                        and self.recent_steps.last.awaiting_delivery)

    def check_readback_delivery(self, receipt):
        """A page reference or a displaced receipt cannot settle a dispatched input."""
        with self.lock:
            if not self.pending_readback():
                return True
            step = self.recent_steps.last
            item = self.observation
            selection = step.action == "select_text"
            delivered = (item and item.get("readbackStep") is step
                         and isinstance(receipt, dict) and receipt.get("view") == step.readback
                         and type(receipt.get("version")) is int and receipt["version"] == item["version"]
                         and receipt.get("executed") is step.executed and not receipt.get("superseded")
                         and receipt.get("verified") is selection
                         and (not selection or receipt.get("selected") is item["selected"])
                         and receipt.get("fieldStep") == item.get("fieldStep")
                         and (not (selection or item.get("fieldStep")) or receipt.get("selectable") is True)
                         and receipt.get("pixelsFollow") is (item["view"] != "status" and not item["unchanged"]))
            if not delivered:
                if item and item.get("readbackStep") is step:
                    item.pop("readbackStep")
                step.observe(window_input.unconfirmed())
                return False
            return True

    def interrupted_input(self):
        previous = self.recent_input()
        if previous and previous[0] == self.handoff_run and (receipt := previous[1].get("lastDesktopInput")):
            return previous[0], receipt
        return None

    def _begin_input(self, action, now):
        """Mark the handoff to the native host only after every local preflight passes."""
        run = self.desktop_run
        if not run or action not in (*window_input.MUTATIONS, *window_input.CONTROL_RECEIPTS):
            return None
        access = self.desktop_access
        if not access or not access.client or not access.lease or access.lease != runtime.active_meeting_id():
            raise ValueError('Application grant changed')
        steps = self.recent_steps
        if not steps or steps.run_id != run:
            self.recent_steps = steps = RecentSteps(
                run, access, self.desktop_visit, self.target["bundleId"], self.grant["policyVersion"])
        owner = window_input.active_turn.get()
        if owner and owner.run_id == run:
            owner.input_sent = True
        return steps.begin(action, now)

    def record_readback(self, generation, receipt):
        # The operation lock serializes a write and its read. A concurrent stop
        # can still replace the binding, in which case the old result is stale.
        with self.lock:
            if (self.generation == generation and self.last_input
                    and self.recent_steps.run_id == current_run.get()):
                step = self.last_input
                step.observe(receipt)
                if self.observation and self.observation['pending'] and receipt.get('readback') != 'unavailable':
                    self.observation['readbackStep'] = step
                    if step.action == 'select_text':
                        # Compare even an empty selection. Keep this flag with
                        # the live observation, outside the handoff history.
                        self.observation['selected'] = receipt['selected']

    def gate(self,client=None,lease=None,allow_busy=False,*,allow_text=False):
        if client is None:
            from .observation import require_local
            require_local(runtime)
        else: runtime.require_meeting(client,lease)
        activities.require_enabled(self.plugin)
        if not runtime.started or runtime.mode!='meeting' or runtime.focus or runtime.restoring:
            raise ValueError('Application attention unavailable')
        # The authenticated frame path may keep observing during a local response.
        if client is not None and not allow_busy and (runtime.active or runtime.interrupt_hold): raise ValueError('Wait for the current response to finish')
        if not allow_text:
            vision.require_enabled(state.load()['settings']['llm'])
        if not runtime.host: raise ValueError('Application executor unavailable')

    def targets(self,plugin='computer',*,purpose=None):
        if plugin not in ('computer','browser'): raise ValueError('Invalid plugin')
        if purpose is not None and (plugin != 'computer' or purpose != game_window.PURPOSE):
            raise ValueError('Invalid application scope')
        activities.require_enabled(plugin)
        if not runtime.host: raise ValueError('Application executor unavailable')
        if purpose == game_window.PURPOSE:
            return self._minecraft_targets()
        return self.available_targets(plugin)

    def _minecraft_targets(self):
        owner=runtime.active_meeting_id()
        if not owner or runtime.focus:
            raise ValueError('Application attention unavailable')
        with self.lock:
            generation=self.generation
            self.game_tickets.clear()
        version,blocked=permissions.before_action()
        result=runtime.host.request('native.targets', {'purpose':game_window.PURPOSE})
        require_system_permissions('targets',result)
        if not game_window.compatible(result):
            raise ValueError('Game window unavailable')
        rows=(row for row in result['targets'] if game_window.JAVA_ID not in blocked
              and isinstance(row.get('bundleId'),str) and row['bundleId'].lower() not in blocked
              and not is_browser(row))
        with self.lock:
            if generation != self.generation or runtime.active_meeting_id()!=owner or runtime.focus:
                raise ValueError('Application grant changed')
            permissions.before_action(version=version)
            self.game_tickets, choices=game_window.choices(rows,version,owner)
            return choices

    def game_generation(self):
        # Other activity gates can call this without taking both controller locks.
        return self.generation if self.purpose==game_window.PURPOSE else None

    def game_status(self):
        with self.lock:
            if self.purpose==game_window.PURPOSE and self.target:
                return game_window.status(self.target,self.generation,self.grant['capabilities'])
            return None

    def refresh_game_status(self):
        """Release exited clients during the renderer's normal status read.

        Do not start a helper or inspect pixels while the player is idle.
        Only the bound helper can prove that a live window is safe to use.
        """
        with self.lock:
            if self.purpose != game_window.PURPOSE or not self.target:
                return None
            generation, pid = self.generation, self.target["ownerPid"]
        if game_window.owner_exited(pid):
            try:
                self.stop("game-exited", game_generation=generation)
            except ValueError:
                # Another selection or explicit stop won the race.
                if generation == self.game_generation():
                    raise
        return self.game_status()

    def available_targets(self, plugin='computer'):
        version, blocked = permissions.before_action(plugin=plugin)
        result = runtime.host.request('native.targets')
        permissions.before_action(version=version, plugin=plugin)
        require_system_permissions('targets', result)
        return {**result, 'targets': [
            row for row in result['targets']
            if row.get('bundleId') and row['bundleId'].lower() not in blocked
            and (plugin != 'browser' or is_browser(row))
        ]}

    def status(self):
        with self.lock:
            target=self.target
            if self.purpose and target:
                target={key:target[key] for key in ('windowId','ownerPid','title')}
                target['name']='Minecraft'
            return {'active': self.target is not None, 'target': target,
                    **({'purpose':self.purpose} if self.purpose else {}),
                    'generation': self.generation, 'plugin': self.plugin,
                    'permissions': sorted(self.grant['capabilities']) if self.grant else [],
                    'stopUnconfirmed': self.stop_unconfirmed, 'stopping': self.stopping}

    def start(self,window,pid,capabilities,client,lease,plugin='computer',*,purpose=None,selection=None,
              application=None, expected_generation=None, foreground=False, release_at_end=False):
        game=purpose==game_window.PURPOSE
        owner = window_input.active_turn.get()
        if type(release_at_end) is not bool or (release_at_end and (
                client is not None or lease is not None or game or owner is None
                or not owner.run_id or owner.run_id != current_run.get())):
            raise ValueError('Invalid application scope')
        if foreground is not False and (foreground is not True or game or application is not None
                or any(v is not None for v in (window, pid, client, lease)) or capabilities != ['observe']):
            raise ValueError('Invalid application scope')
        if application is not None and (game or window is not None or pid is not None or client is not None):
            raise ValueError('Invalid application scope')
        if (purpose is not None and (not game or not client or not lease or not selection or plugin!='computer')
                or purpose is None and selection is not None):
            raise ValueError('Invalid application scope')
        if plugin not in ('computer','browser') or not set(capabilities)<= {'observe','interact'} or 'observe' not in capabilities:
            raise ValueError('Invalid application scope')
        if not runtime.host:
            raise ValueError('Application executor unavailable')
        operation = 'control' if 'interact' in capabilities else 'observe'
        with runtime.host.control, self.lock:
            if expected_generation is not None and expected_generation != self.generation:
                raise ValueError('Application grant changed')
            # A model may bind without also reading a control. Its first
            # cancellation must retire that grant even before an observation.
            run = current_run.get() if client is None and not game else None
            if run and owner and owner.review_only:
                if owner.run_id != run or 'interact' in capabilities:
                    raise ValueError('Input outcome unknown')
                # A check may borrow an existing window, never leave a new one
                # bound. Decide under the grant lock, before creating its ticket.
                if not self.target:
                    release_at_end = True
            if run and 'interact' in capabilities and self.requires_review():
                raise ValueError('Input outcome unknown')
            if release_at_end:
                if self.target or not runtime.owns_local_run(run):
                    raise ValueError('Application grant changed')
                meeting = runtime.active_meeting_id()
                if not meeting:
                    raise ValueError('Application grant changed')
            if self.turn_window is not None and (owner is None or owner.release_ticket is not self.turn_window):
                raise ValueError('Application grant changed')
            if (not game and not self.purpose and self.target and not self.stop_unconfirmed and not self.stopping
                    and plugin == self.plugin and window == self.target['windowId']
                    and pid == self.target['ownerPid']
                    and set(capabilities) <= set(self.grant['capabilities'])):
                self.validate(self.generation,client,lease)
                require_system_permissions(operation, read_system_permissions(runtime.host))
                if run:
                    self.desktop_run = run
                return self.status()
            if self.target or self.stop_unconfirmed or self.stopping:
                raise ValueError('Stop the current application activity first')
            if activity_lifecycle.occupied("minecraft") or game and activity_lifecycle.occupied('computer','browser'):
                raise ValueError('Another activity owns attention')
            self.plugin=plugin
            visit = None if game else self.current_visit()
            if not game and visit and visit.mode == 'pet' and not visit.observation:
                raise ValueError('computer.paused')
            # Text-model fallback is for ordinary desktop windows only. It
            # never relaxes a consent switch, a system grant, or the game gate.
            text_only = False
            try:
                self.gate(client,lease)
            except vision.VisionError as error:
                if game or str(error) != 'vision.disabled':
                    raise
                self.gate(client,lease,allow_text=True)
                text_only = True
            version,blocked=permissions.before_action(plugin=plugin)
            scope={'purpose':purpose} if game else {}
            if foreground:
                scope = {'foreground': True, 'blocked': blocked}
                # The helper must select exactly one focused window. Do not
                # infer foreground from z-order, titles or the first allowed row.
                result = runtime.host.request('native.targets', scope)
                permissions.before_action(version=version, plugin=plugin)
                target = _foreground_target(result)
                window, pid = target['windowId'], target['ownerPid']
            elif application is not None:
                # Exact selection stays inside the host boundary. Only this
                # one window will reach Pi, and native.start rechecks identity.
                result = self.available_targets(plugin)
                require_system_permissions(operation, result)
                matches = window_input.application_match(result['targets'], application)
                if len(matches) != 1:
                    return {'active': False, 'match': 'ambiguous' if matches else 'missing'}
                target = matches[0]
                window, pid = target['windowId'], target['ownerPid']
            else:
                result=runtime.host.request('native.targets',{'windowId':window,'ownerPid':pid,**scope})
                require_system_permissions(operation, result)
                target=next((row for row in result['targets'] if row.get('windowId')==window and row.get('ownerPid')==pid), None)
            if not target or not target.get('bundleId') or not target.get('path'):
                raise ValueError('Target window no longer exists')
            if game:
                ticket=self.game_tickets.pop(selection,None)
                if (not game_window.compatible(result) or game_window.JAVA_ID in blocked or is_browser(target)
                        or not game_window.selected(ticket,target,version,lease)
                        or not isinstance(target.get('title'),str) or runtime.active_meeting_id()!=lease):
                    raise ValueError('Application grant changed')
                scope['gameInstance']=target['gameInstance']
            permissions.before_action(target,version,plugin=plugin)
            # No raw desktop, background visit, game or text-only binding can
            # start a live source. Native support is negotiated independently.
            opted_in = (visit and visit.observation and visit.mode == 'pet' and not game
                        and visit.epoch == runtime.epoch and visit.lease == runtime.active_meeting_id())
            live = bool(opted_in and visit.live_window and not text_only)
            speed = visit.action_speed if opted_in and 'interact' in capabilities else 'balanced'
            host, epoch = runtime.host, runtime.epoch
            access = None if game else DesktopAccess.current(runtime)
            started=host.request('native.start',{
                **scope,
                **({'liveWindow': True} if live else {}),
                **({'textSelection': True} if not game and not text_only and 'interact' in capabilities else {}),
                **({'actionSpeed': speed} if speed != 'balanced' else {}),
                'windowId':window,'ownerPid':pid,'permissions':capabilities,
                'bundleId':target['bundleId'],'path':target['path'],
                'permit':runtime.host.permit('native-start'),
            })
            self.game_tickets.clear()
            try:
                if (not started.get('bindingId') or (game and not game_window.compatible(started))
                        or (foreground and not _foreground_protocol(started))):
                    raise ValueError('Game window unavailable' if game else 'Application grant changed')
                self.gate(client, lease, allow_text=text_only)
                if release_at_end and (not isinstance(started['bindingId'],str) or not started['bindingId'].strip()
                                       or runtime.host is not host or runtime.epoch != epoch
                                       or runtime.active_meeting_id() != meeting or not runtime.owns_local_run(run)):
                    raise ValueError('Application grant changed')
                permissions.before_action(target, version, plugin=plugin)
                if game:
                    if runtime.active_meeting_id()!=lease or activity_lifecycle.occupied('computer','browser'):
                        raise ValueError('Application grant changed')
                elif (access != DesktopAccess.current(runtime) or self.current_visit() is not visit
                      or self.handed_back()):
                    raise ValueError('Application grant changed')
            except Exception:
                self.stop_unconfirmed=True
                if runtime.host is host:
                    self.stop()
                raise
            self._forget_steps(preserve_check=bool(run))
            self.desktop_access = access
            self.desktop_visit = visit
            self.desktop_run = run
            self.text_only=text_only
            self.purpose=purpose
            self.game_owner=lease if game else None
            self.session_id=started['bindingId']
            self.window_views=type(started.get("observationProtocol")) is int and started["observationProtocol"]==1
            self.can_locate=(self.window_views and type(started.get("locateProtocol")) is int
                             and started["locateProtocol"] == 1)
            self.can_control = (not game and self.window_views and 'interact' in capabilities
                                and type(started.get("controlProtocol")) is int and started["controlProtocol"] == 1)
            self.can_point = (self.can_control and type(started.get('pointProtocol')) is int
                              and started['pointProtocol'] == 1)
            self.can_guide = (not game and not text_only and self.window_views and 'interact' in capabilities
                              and type(started.get('guideProtocol')) is int and started['guideProtocol'] == 1)
            self.can_guide_path = (self.can_guide and type(started.get('guidePathProtocol')) is int
                                   and started['guidePathProtocol'] == 1)
            self.can_pointer = (not game and not text_only and self.window_views and 'interact' in capabilities
                                and type(started.get('pointerProtocol')) is int and started['pointerProtocol'] == 1)
            self.can_horizontal_scroll = (not game and not text_only and self.window_views
                                          and 'interact' in capabilities
                                          and type(started.get('horizontalScrollProtocol')) is int
                                          and started['horizontalScrollProtocol'] == 1)
            self.can_select = (not game and not text_only and self.window_views and 'interact' in capabilities
                               and type(started.get('textSelectionProtocol')) is int
                               and started['textSelectionProtocol'] == 1)
            self.can_traverse = (self.can_select and type(started.get('fieldTraversalProtocol')) is int
                                 and started['fieldTraversalProtocol'] == 2)
            self.live_window = (live and self.window_views and type(started.get('liveWindowProtocol')) is int
                                and started['liveWindowProtocol'] == 1)
            self.change_wait = (self.live_window and type(started.get('changeWaitProtocol')) is int
                                and started['changeWaitProtocol'] == 1)
            self.target=target
            self.grant={'capabilities':list(capabilities),'policyVersion':version}
            if foreground:
                self.grant['foreground'] = (window, pid, target['bundleId'], target['path'])
            self.epoch=runtime.epoch
            self.fingerprint=vision.fingerprint(state.load()['settings']['llm'])
            self.generation+=1
            result = self.status()
            if owner and owner.run_id == run:
                # Register before the first read. A failed read, explicit
                # release or handoff can then consume only this exact grant.
                owner.release_ticket = None
                if release_at_end:
                    self.turn_window = owner.release_ticket = _TurnWindow(
                        run, self.generation, self.session_id, meeting, host, epoch, visit)
                    result.update(releaseAtEnd=True, releaseNotice=window_input.RELEASE_NOTICE)
            return result

    def _owns_turn_window(self, ticket):
        """Called under self.lock. The native stop command has no target of its own."""
        return (ticket is not None and ticket is self.turn_window and self.target is not None and not self.purpose
                and self.desktop_run == ticket.run_id and self.generation == ticket.generation
                and self.session_id == ticket.binding_id and self.desktop_visit is ticket.visit
                and self.epoch == ticket.epoch == runtime.epoch and runtime.host is ticket.host
                and runtime.active in (None, ticket.run_id) and runtime.active_meeting_id() == ticket.lease)

    def finish_turn(self, owner, *, disconnected=False):
        if disconnected and owner.run_id:
            # A closed stream can unwind Pi before the transport's stop
            # worker runs. Retire this window while we still own the ticket.
            try:
                self.interrupt_desktop(owner.run_id)
            except Exception:
                # The stop latch prevents re-entry even if the host failed.
                pass
        ticket = owner.release_ticket
        if ticket is None or owner.run_id != ticket.run_id:
            return
        try:
            self.stop('turn-ended', desktop_generation=ticket.generation, ticket=ticket)
        except Exception:
            # The stop latch prevents re-entry without masking a provider
            # failure or converting a scheduled release into confirmation.
            pass

    @property
    def field_step(self):
        if self.selection_run and self.can_traverse:
            return (self.observation or {}).get('fieldStep')

    def finish_selection(self, run_id):
        """A pending replacement belongs only to the turn that selected the field."""
        with self.lock:
            if not run_id or self.selection_run != run_id or self.purpose:
                return
            generation = self.generation
        try:
            self.stop('selection-ended', desktop_generation=generation)
        except Exception:
            # As for live reads, a failed stop blocks re-entry without
            # obscuring an earlier provider or cancellation failure.
            pass

    def finish_live(self, run_id):
        """Retire this turn's single-window reader, not another turn's current window."""
        with self.lock:
            if not run_id or not self.live_read or self.live_read[0] != run_id:
                return
            _, read_id = self.live_read
            self.live_read = None
            generation, binding_id = self.generation, self.session_id
        try:
            runtime.host.request('native.finishReads', {'bindingId': binding_id, 'liveReadId': read_id})
        except Exception:
            # Never leave a stream unattended or hide an earlier model error.
            # A failed full stop latches stop_unconfirmed and blocks re-entry.
            try:
                self.stop('live-reader-lost', desktop_generation=generation)
            except Exception:
                pass

    def validate(self,generation,client=None,lease=None):
        self.gate(client,lease,allow_busy=True,allow_text=self.text_only)
        if self.turn_window and (current_run.get() != self.turn_window.run_id
                                or not self._owns_turn_window(self.turn_window)):
            raise ValueError('Application grant changed')
        if not self.target or generation!=self.generation or self.epoch!=runtime.epoch or self.fingerprint!=vision.fingerprint(state.load()['settings']['llm']):
            raise ValueError('Application grant changed')
        if not self.purpose and (self.current_visit() is not self.desktop_visit
                                 or self.desktop_access != DesktopAccess.current(runtime)):
            raise ValueError('Application grant changed')
        if self.live_window and self.desktop_visit.lease != runtime.active_meeting_id():
            raise ValueError('Application grant changed')
        if self.purpose and (self.game_owner != runtime.active_meeting_id() or lease is not None and lease!=self.game_owner):
            raise ValueError('Application grant changed')
        return permissions.before_action(self.target,self.grant['policyVersion'],plugin=self.plugin)

    def _same_observation(self, item, version):
        return (item is not None and type(version) is int and version>0 and item['version']==version
                and item['generation']==self.generation and item['run']==current_run.get())

    def _fresh(self, item, version):
        return self._same_observation(item, version) and 0 <= time.monotonic() - item['observed'] <= 15

    def retire_input(self, *, desktop=False):
        """An explicit model read displaces old input, even when that read fails."""
        with self.lock:
            if self.observation and self.observation['run'] == current_run.get():
                self.observation = None
            # Region and change requests still need the last published transform
            # for their own validation. A desktop read changes coordinate space.
            if desktop and self.baseline and self.baseline['run'] == current_run.get():
                self.projection = self.baseline = None

    def publish_status(self, version):
        """A text-only observation becomes actionable only on the next model step."""
        with self.lock:
            item = self.observation
            # Ignore unrelated receipts. A pending foreground receipt must pass
            # the publication TTL check even if it expired while waiting for Pi.
            matches = self._same_observation if self.grant and self.grant.get('foreground') else self._fresh
            if not matches(item, version) or not item['pending']:
                return
            if item['view'] not in ('status', 'control') and not item['unchanged']:
                return
            generation = self.generation
        self.validate_projection(generation, item, publish=True)

    def _projection_authority(self, generation, observed):
        policy = self.validate(generation)
        if self.observation is not observed:
            raise ValueError('Observation mapping unavailable')
        if observed is not None and not self._fresh(observed, observed['version']):
            raise ValueError('Observation mapping unavailable')
        return policy

    def _publish_observation(self, observed):
        if step := observed.pop('readbackStep', None):
            step.awaiting_delivery = False
        observed['pending'] = False
        if observed['view'] not in ('status', 'control'):
            self.baseline = observed

    def validate_projection(self,generation,observed,*,publish=False):
        expected = None
        try:
            with self.lock:
                if self.grant and self.generation == generation:
                    expected = self.grant.get('foreground')
                policy = self._projection_authority(generation, observed)
                if not publish or observed is None:
                    return
                if not expected:
                    self._publish_observation(observed)
                    return
                host = runtime.host
            # A screenshot may wait for Pi's next step after the native helper
            # finished. Recheck only the original foreground window, outside the
            # stop lock. No input, fresh pixels, title inventory or permission UI.
            result = host.request('native.targets', {
                'foreground': True, 'blocked': policy[1],
                'windowId': expected[0], 'ownerPid': expected[1],
            })
            target = _foreground_target(result)
            identity = (target['windowId'], target['ownerPid'], target['bundleId'], target['path'])
            if identity != expected or target['bounds'] != observed['bounds']:
                raise ValueError('Application grant changed')
            with self.lock:
                self._projection_authority(generation, observed)
                if runtime.host is not host:
                    raise ValueError('Application grant changed')
                self._publish_observation(observed)
        except Exception:
            if not expected:
                raise
            with self.lock:
                current = self.generation == generation and self.observation is observed
            if current:
                try:
                    self.interrupt_desktop(current_run.get(), expected_generation=generation)
                except Exception:
                    # A failed stop records stop_unconfirmed and denies re-entry.
                    pass
            raise vision.VisionError('computer.revoked') from None

    def bind_observation(self,generation,version,dimensions):
        """Bind provider image coordinates to this exact authorized window observation."""
        with self.lock:
            self.validate(generation)
            observed=self.observation
            width,height=dimensions.get('width'),dimensions.get('height')
            if (not self._fresh(observed,version) or observed['view'] in ('status', 'control') or observed['unchanged']
                    or type(width) is not int or type(height) is not int or not 0<width<=1536 or not 0<height<=1536):
                raise ValueError('Observation mapping unavailable')
            bounds=observed['bounds']
            if not isinstance(bounds, dict) or any(
                    type(bounds.get(k)) not in (int, float) or not math.isfinite(bounds[k]) or bounds[k] <= 0
                    for k in ('width', 'height')):
                raise ValueError('Observation mapping unavailable')
            _, _, rw, rh = _source_rect(observed)
            if observed.get('overviewReadback'):
                # Hosts can supply a smaller preview but must retain the full aspect ratio.
                scale = max(width, height) / max(rw, rh)
                if (scale > 1 or max(width, height) > 512 or abs(width - max(1, rw * scale)) > .501
                        or abs(height - max(1, rh * scale)) > .501):
                    raise ValueError('Observation mapping unavailable')
            if observed["view"] == "locate":
                edge = min(512, max(rw, rh))
                if (max(width, height) != edge or abs(width - rw * edge / max(rw,rh)) > .501
                        or abs(height - rh * edge / max(rw,rh)) > .501):
                    raise ValueError("Observation mapping unavailable")
            self.projection={**observed,'imageWidth':width,'imageHeight':height}
            mapping = {'imageWidth':width,'imageHeight':height,'coordinateSpace':'image-pixels'}
            for key in ("labelRect", "changedRect"):
                if observed.get(key):
                    mapping[key] = _map_label(observed, observed[key], width, height)
            return mapping

    def _region(self,command,version):
        p=self.projection
        if not self.window_views or not self._fresh(p,version) or not self._fresh(self.baseline,version):
            raise ValueError('Observation mapping unavailable')
        left,top,width,height=_source_rect(p)
        x,y,w,h=(command[k] for k in ('x','y','width','height'))
        iw,ih=p['imageWidth'],p['imageHeight']
        if x+w>iw or y+h>ih:
            raise ValueError('Invalid observation coordinate')
        # Round outward once in the original bitmap, including nested crops.
        x0,y0=x*width//iw,y*height//ih
        x1,y1=((x+w)*width+iw-1)//iw,((y+h)*height+ih-1)//ih
        return {'x':left+x0,'y':top+y0,'width':x1-x0,'height':y1-y0}

    def _map_coordinates(self,command,version):
        projection=self.projection
        if not self._fresh(projection,version):
            raise ValueError('Observation mapping unavailable')
        left,top,width,height=_source_rect(projection)
        iw, ih = projection['imageWidth'], projection['imageHeight']
        sx = projection['bounds']['width'] / projection['sourceWidth']
        sy = projection['bounds']['height'] / projection['sourceHeight']
        if command['action'] == 'guide' and command.get('shape') == 'path':
            if not self.can_guide_path or set(command) != {'action','shape','points'}:
                raise ValueError('Invalid observation request')
            points = [{'x':(left + p['x']*width/iw)*sx, 'y':(top + p['y']*height/ih)*sy}
                      for p in window_input.path_points(command['points'],iw,ih)]
            # Reserve the entire ink region, including both endpoint markers
            # and the dark outline. The selected crop can be much smaller
            # than the window that supplied the original change baseline.
            x0,y0 = (math.floor(min(p[k] for p in points))-10 for k in ('x','y'))
            x1,y1 = (math.ceil(max(p[k] for p in points))+10 for k in ('x','y'))
            spans = [math.hypot(b['x']-a['x'],b['y']-a['y']) for a,b in zip(points,points[1:])]
            if (x0 < left*sx or y0 < top*sy or x1 > (left+width)*sx or y1 > (top+height)*sy
                    or max(x1-x0,y1-y0) > 320 or (x1-x0)*(y1-y0) > 49152
                    or min(spans) < 18 or sum(spans) > 480):
                raise ValueError('Invalid observation coordinate')
            return {**command, 'points':points}
        x,y=command.get('x'),command.get('y')
        if (any(isinstance(v,bool) or not isinstance(v,(int,float)) or not math.isfinite(v) for v in (x,y))
                or not 0<=x<projection['imageWidth'] or not 0<=y<projection['imageHeight']):
            raise ValueError('Invalid observation coordinate')
        mapped = {**command, 'x': (left + x*width/iw)*sx, 'y': (top + y*height/ih)*sy}
        if command['action'] == 'drag':
            dest_x, dest_y = command['toX'], command['toY']
            if not (0 <= dest_x < iw and 0 <= dest_y < ih):
                raise ValueError('Invalid observation coordinate')
            mapped.update(toX=(left + dest_x*width/iw)*sx, toY=(top + dest_y*height/ih)*sy)
            if not 6 <= math.hypot(mapped['toX']-mapped['x'], mapped['toY']-mapped['y']) <= 480:
                raise ValueError('Invalid observation coordinate')
        if command['action'] == 'guide' and command['shape'] == 'box':
            # The whole selection must lie in the published crop, even for a
            # full-window baseline that produced only a small changed area.
            w, h = command['width'], command['height']
            if x+w > iw or y+h > ih:
                raise ValueError('Invalid observation coordinate')
            w, h = w*width/iw*sx, h*height/ih*sy
            if not (4 <= w <= 320 and 4 <= h <= 320 and w*h <= 49152):
                raise ValueError('Invalid observation coordinate')
            mapped.update(width=w, height=h)
        return mapped

    def execute(self, command, version=None, *, expected_generation=None, for_projection=False,
                after_version=None, requires_readback=False):
        with self.operation:
            generation = self.generation if expected_generation is None else expected_generation
            return self._execute(command, version, generation, for_projection=for_projection,
                                 after_version=after_version, requires_readback=requires_readback)

    def _execute(self, command, version, generation, *, for_projection, after_version, requires_readback):
        host=runtime.host
        if not host:raise ValueError('Application executor unavailable')
        with self.lock:
            self.validate(generation)
            reading=command['action']=='observe'
            game=self.purpose==game_window.PURPOSE
            if not game and self.handed_back():
                raise ValueError('Desktop returned to player')
            if not game and not reading and self.requires_review():
                raise ValueError('Input outcome unknown')
            if game:
                if reading and (command.get('view','window') not in game_window.VIEWS or not for_projection):
                    raise ValueError('Invalid observation request')
                if reading and 'waitForGame' in command and (
                    command['waitForGame'] is not True or command.get('view') != 'overview'
                    or 'interact' not in self.grant['capabilities']
                ):
                    raise ValueError('Invalid observation request')
                if not reading:
                    command=game_window.pulse({**command,'version':version})
                    command.pop('version')
            elif command['action']=='game' or 'waitForGame' in command:
                raise ValueError('Invalid application scope')
            method='native.observe' if reading else 'native.action'
            view=command.get('view','window')
            if self.text_only:
                if ((reading and view not in ('status', 'control')) or
                        (not reading and command['action'] not in ('focus', 'press', 'set_checked', 'point'))):
                    raise vision.VisionError('vision.disabled')
            previous=self.baseline
            if self.selection_run and self.selection_run != current_run.get():
                raise ValueError('Invalid observation request')
            if self.selection_run and not reading:
                if self.field_step == 'navigate':
                    if command['action'] != 'key' or command.get('key') not in ('tab','shiftTab'):
                        raise ValueError('Invalid observation request')
                elif self.field_step == 'select':
                    if command['action'] != 'select_text' or command.get('mode') != 'all':
                        raise ValueError('Invalid observation request')
                elif command['action'] not in ('type','select_text'):
                    raise ValueError('Invalid observation request')
            if not reading:
                if 'interact' not in self.grant['capabilities']:
                    raise ValueError('Interaction not granted')
                if not self._fresh(self.observation,version) or self.observation['pending']:
                    raise ValueError('Observation mapping unavailable')
                if game and (not current_run.get() or self.blocked_run==current_run.get()
                             or self.baseline is not self.observation or not self.observation.get('gameReady')
                             or not self._fresh(self.projection,version)):
                    raise ValueError('Observation mapping unavailable')
                if not game:
                    if command['action'] == 'select_text':
                        if (not self.can_select or not current_run.get() or self.observation['view'] != 'status'
                                or self.observation.get('selectable') is not True):
                            raise ValueError('Observation mapping unavailable')
                        self.selection_run = current_run.get()
                    if command['action'] == 'point' and not self.can_point:
                        raise ValueError('Invalid observation request')
                    if command['action'] == 'guide' and (not self.can_guide or self.baseline is not self.observation):
                        raise ValueError('Observation mapping unavailable')
                    if command['action'] in window_input.POINTER_FIELDS and (
                            not self.can_pointer or self.baseline is not self.observation):
                        raise ValueError('Observation mapping unavailable')
                    window_input.check_reference(command, self.observation, self.can_control)
                if command['action'] in ('click','scroll','guide',*window_input.POINTER_FIELDS):
                    command=self._map_coordinates(command,version)
            elif view in ('locate', 'control'):
                supported = self.can_locate if view == 'locate' else self.can_control and 'interact' in self.grant['capabilities']
                if not supported or not for_projection:
                    raise ValueError('Invalid observation request')
                command = observation_command({key:v for key,v in command.items() if key != "action"})
            elif view=='region':
                command={'action':'observe','view':view,'base':version,'region':self._region(command,version)}
            elif view=='changes':
                if 'waitMs' in command and (not self.change_wait or not for_projection):
                    raise ValueError('Invalid observation request')
                if self.window_views and self._fresh(previous,version) and previous['view'] not in ('region','locate'):
                    command={**command,'base':version}
                elif 'waitMs' in command:
                    raise ValueError('Observation mapping unavailable')
                else:
                    command={'action':'observe','view':'overview'}
            elif view=='status' and not self.window_views:
                # An old host ignores observe options and would capture pixels.
                method='native.targets'
            self.observation=self.projection=None
            if reading:self.baseline=None
            observed=time.monotonic()
            params={'command':command,'version':version,'bindingId':self.session_id,'permit':host.permit('native-action')}
            if method=='native.targets':
                params={'windowId':self.target['windowId'],'ownerPid':self.target['ownerPid']}
            step = None
            if not game:
                self.desktop_run = current_run.get()
                if (self.live_window and self.desktop_run and reading and for_projection
                        and view in ('window', 'overview', 'changes', 'region')):
                    if not self.live_read or self.live_read[0] != self.desktop_run:
                        self.live_read = (self.desktop_run, uuid.uuid4().hex)
                    params['liveReadId'] = self.live_read[1]
                if not reading:
                    step = self._begin_input(command['action'], observed)
        try:
            result = host.request(method, params)
            if game and not reading and result.get('executed') is not True:
                raise ValueError('Game input interrupted')
        except Exception as error:
            # For a single pixel click/scroll the helper checks its tile before
            # posting any edge. Discard this version, but allow looking for a
            # new target. A key, editor, gesture or transport failure has no
            # such pre-dispatch guarantee.
            if (step is not None and step.action in ('click', 'scroll')
                    and isinstance(error, HostError) and str(error) == 'STALE_OBSERVATION'):
                with self.lock:
                    if generation == self.generation and self.last_input is step:
                        step.state = 'not_sent'
                        step.executed = False
                        owner = window_input.active_turn.get()
                        if owner and owner.run_id == self.desktop_run:
                            owner.input_sent = False
                        raise StalePointer('STALE_OBSERVATION') from error
            if not game and method == 'native.action' and str(error) in window_input.PLAYER_REVIEWS:
                # A review is a terminal refusal, not an input attempt. A
                # future interaction must start from a fresh binding and image.
                with self.lock:
                    if generation == self.generation:
                        if step is not None and self.last_input is step:
                            step.state = 'handed_back'
                            step.executed = False
                            self.recent_steps.handed_back = True
                        self.handoff_run = current_run.get()
                try:
                    self.stop('player-review', desktop_generation=generation)
                except Exception:
                    # A failed stop latches stop_unconfirmed. Preserve the
                    # reason for the refusal and never replay this action.
                    pass
            # A revoked live feed must not be reopened through the next tool or
            # widened to a desktop capture. A late refusal belongs to its old window.
            lost_live = 'liveReadId' in params and str(error) in LIVE_HANDOFF
            if not game and (lost_live or str(error) in ('USER_TAKEOVER', 'FOCUS_CHANGED')):
                try:
                    self.interrupt_desktop(current_run.get(), expected_generation=generation)
                except Exception:
                    # Stop marks its acknowledgement as unknown. Preserve the
                    # original handoff signal, which prevents any further input.
                    pass
            if game and str(error) in ('TARGET_GONE','APP_IDENTITY_CHANGED','TARGET_HIDDEN','SCREEN_PERMISSION_REQUIRED'):
                # A replacement target can never inherit the old selection.
                try:
                    self.stop('game-window-lost',game_generation=generation)
                except Exception:
                    # A concurrent stop won, or the native stop is marked unconfirmed.
                    pass
            elif game and not reading:
                # A partial pulse may have happened before a window, focus or transport change.
                with self.lock:
                    if generation==self.generation:
                        self.blocked_run=current_run.get()
            raise
        finally:
            if method == 'native.action':
                # An interrupted or timed-out input may already have changed the display.
                from .computer import computer
                computer.invalidate_after_input()
        with self.lock:
            self.validate(generation)
            if not reading:
                if game:
                    return {'executed':True,'verified':False,'notice':'Observe again to check the effect in game.'}
                named = command['action'] in window_input.CONTROL_RECEIPTS
                if named:
                    result = window_input.control_receipt(command, result)
                if step is not None and self.last_input is step:
                    receipt = result if named else window_input.dispatch_receipt(result)
                    step.acknowledge(receipt, requires_readback=requires_readback)
                return result
            hints=game_window.evidence(result) if game else {}
            if method=='native.targets':
                require_system_permissions('observe',result)
                target=next((t for t in result['targets'] if all(t.get(k)==self.target[k]
                             for k in ('windowId','ownerPid','bundleId','path'))),None)
                if not target:raise ValueError('Application grant changed')
                return {'view':'status','bounds':target.get('bounds'),'windowId':target['windowId'],'pixelsFollow':False}
            if after_version is not None:
                _check_readback(result, self.target, after_version, view)
            if view=='changes' and command['view']=='overview':
                result.update(view='overview',baselineReset=True)
            if 'base' in command and result.get('baselineReset') is not True:
                if (not self._fresh(previous,version)
                        or any(result.get(k)!=previous[k] for k in ('bounds','sourceWidth','sourceHeight'))):
                    raise ValueError('Observation mapping unavailable')
                result['baseVersion']=version
            if view=='region' and (result.get('baselineReset') or result.get('sourceRect')!=command['region']):
                raise ValueError('Observation mapping unavailable')
            unchanged=view=='changes' and result.get('changed') is False and 'base' in command
            if view=='status':
                step_name = result.get('fieldStep')
                result=_window_status(result,'interact' in self.grant['capabilities'])
                if not self.can_select or self.text_only:
                    result.pop('selectable',None)
                if (self.can_traverse and self.selection_run and after_version is not None and
                        result.get('selectable') and step_name in ('replace', 'navigate', 'select')):
                    result['fieldStep'] = step_name
            elif view == 'control':
                result = window_input.control_evidence(result)
                if 'version' not in result:
                    return result
            elif view == 'locate':
                result = _locate_receipt(result)
                if result["match"] != "unique":
                    return result
            elif unchanged:
                result.pop('data',None)
                result['pixelsFollow']=False
            elif for_projection and not result.get('data'):
                raise ValueError('Observation mapping unavailable')
            if "changedRect" in result:
                if view != "changes" or "baseVersion" not in result or result.get("changed") is not True:
                    raise ValueError("Observation mapping unavailable")
                result.setdefault("sourceRect", None)
                _validate_box(result, "changedRect")
            self.observation={'version':result.get('version'),'bounds':result.get('bounds'),'generation':generation,
                              'selectable':view=='status' and result.get('selectable') is True,
                              'fieldStep':result.get('fieldStep') if view=='status' else None,
                              'run':current_run.get(),'observed':observed,'view':view,'unchanged':unchanged,
                              'pending':for_projection, 'overviewReadback':after_version is not None and view == 'overview',
                              'role':result.get('role') if view == 'control' else None,
                              'gameReady':game and game_window.ready(view,result),
                              'sourceWidth':result.get('sourceWidth',1),'sourceHeight':result.get('sourceHeight',1),
                              'sourceRect':result.get('sourceRect'), 'labelRect':result.get('labelRect'),
                              'changedRect':result.get('changedRect')}
            if unchanged:self.baseline=self.observation
            result.update(hints)
            return result

    def frame(self,client,lease):
        # Compatibility endpoint: desktop sense never consumes an input binding/version.
        from .computer import computer
        runtime.require_meeting(client,lease)
        if self.game_status():
            raise ValueError('Application attention unavailable')
        return computer.desktop_frame()

    def stop(self,reason='stopped',*,game_generation=None,desktop_generation=None,ticket=None):
        with self.lock:
            host=runtime.host
            if reason == 'turn-ended' and not self._owns_turn_window(ticket):
                return self.status()
            if reason in ('momo_released_window', 'first-view-failed'):
                owner = window_input.active_turn.get()
                requested = owner.release_ticket if owner else None
                if (self.turn_window or requested) and (not self._owns_turn_window(requested)
                        or requested.run_id != current_run.get()):
                    if reason == 'first-view-failed':
                        return self.status()
                    raise ValueError('Application grant changed')
            if desktop_generation is not None and (desktop_generation != self.generation or self.purpose):
                if reason == 'momo_released_window':
                    raise ValueError('Application grant changed')
                return self.status()
            if game_generation is not None and (game_generation != self.generation or not self.purpose):
                raise ValueError('Application grant changed')
            # A tool release can precede the first sentence. Preserve only the
            # current turn's bounded receipt, never the grant or observation.
            own_release = (reason in ('momo_released_window','turn-ended','selection-ended') and not self.purpose
                           and self.recent_steps is not None
                           and self.recent_steps.run_id == (ticket.run_id if ticket else current_run.get()) == self.desktop_run)
            if own_release:
                self.recent_steps.handed_back = True
            if reason not in ('desktop-handoff', 'player-review') and not own_release:
                self._forget_steps(preserve_check=reason in (
                    'momo_released_window', 'turn-ended', 'selection-ended', 'first-view-failed'))
            if self.stopping:return self.status()
            scoped = self.turn_window is not None
            self.turn_window = None
            self.desktop_access = None
            self.game_tickets.clear()
            self.purpose=self.blocked_run=self.game_owner=self.desktop_run=self.desktop_visit=None
            had_binding=self.target is not None or self.stop_unconfirmed
            self.generation+=1
            self.target=self.grant=None
            self.session_id=None
            self.observation=self.projection=self.baseline=None
            self.live_window=False
            self.change_wait=False
            self.can_pointer=False
            self.can_horizontal_scroll=False
            self.can_guide_path=False
            self.can_select=False
            self.can_traverse=False
            self.selection_run=None
            self.live_read=None
            self.window_views=self.can_locate=self.can_control=self.can_point=self.can_guide=self.text_only=False
            self.stopping=True
        try:
            if had_binding:
                reply = host.request('native.stop') if host else None
                if scoped and (not isinstance(reply,dict) or reply.get('stopped') is not True):
                    raise ValueError('Window stop unconfirmed')
        except Exception:
            with self.lock:
                self.stop_unconfirmed = True
                self._forget_steps(preserve_check=True)
            raise
        else:
            with self.lock:self.stop_unconfirmed=False
        finally:
            with self.lock:self.stopping=False
        return self.status()

def _foreground_target(reply):
    # The read-only helper needs screen and AX focus evidence, not an input grant.
    require_system_permissions('control', reply)
    rows = reply.get('targets')
    if (not _foreground_protocol(reply) or not isinstance(rows, list) or len(rows) != 1
            or not isinstance(rows[0], dict)):
        raise ValueError('Application grant changed')
    target = {key: rows[0][key] for key in ('name', 'windowId', 'ownerPid', 'bundleId', 'path', 'bounds')
              if key in rows[0]}
    box = target.get('bounds')
    if (any(type(target.get(k)) is not int or not 1 <= target[k] <= 0xffffffff
            for k in ('windowId', 'ownerPid'))
            or any(not isinstance(target.get(k), str) or not target[k] for k in ('bundleId', 'path'))
            or not isinstance(box, dict) or set(box) != {'x', 'y', 'width', 'height'}
            or any(type(v) not in (int, float) or not math.isfinite(v) for v in box.values())
            or min(box['width'], box['height']) <= 0):
        raise ValueError('Application grant changed')
    return target


def _foreground_protocol(reply):
    return all(type(reply.get(key)) is int and reply[key] == 1
               for key in ('foregroundProtocol', 'observationProtocol'))


native_control=NativeControl()
activity_lifecycle.register("native", activity_lifecycle.Controller(
    busy=lambda: bool(native_control.target or native_control.stopping or native_control.stop_unconfirmed),
    stop=lambda reason: native_control.stop(reason), scope=lambda: native_control.plugin,
    window_only=lambda: native_control.game_generation() is not None,
    visit_changed=lambda visit: native_control.end_visit(visit),
    interrupt_desktop=lambda run_id: native_control.interrupt_desktop(run_id),
))
