import DesktopPetEntry from '../components/DesktopPetEntry';
import MinecraftChatActivity from '../features/minecraft/MinecraftChatActivity';
import {desktopWindowAvailable} from '../services/desktopWindow';
import {useActivities} from '../services/extensionActivities';

/** Game control stays available independently of desktop access. */
export default function ExtensionActivities() {
 const {minecraft, gameWindow} = useActivities();
 return <>
  {desktopWindowAvailable() && <DesktopPetEntry gameWindow={gameWindow}/>}
  {(minecraft || gameWindow) && <MinecraftChatActivity/>}
 </>;
}
