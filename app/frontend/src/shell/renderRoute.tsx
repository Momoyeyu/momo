import type {MeetingSnapshot} from '../services/meetingClient';
import type {Route} from '../router';
import Title from '../pages/Title';
import Chat from '../pages/Chat';
import Settings from '../pages/Settings';
import Backlog from '../pages/Backlog';

export function renderRoute(route: Route, active: boolean, meeting: MeetingSnapshot, onHome: () => void) {
  switch (route) {
    case "title":
      return <Title active={active} />;
    case "chat":
      return <Chat active={active} attention={meeting.attention} leaseId={meeting.lease?.leaseId ?? ''} onHome={onHome} />;
    case "settings":
      return <Settings />;
    case "backlog":
      return <Backlog active={active} />;
  }
}
