import {
  CloudIcon,
  CpuIcon,
  DesktopIcon,
  DeviceMobileIcon,
  DeviceTabletIcon,
  GameControllerIcon,
  HardDrivesIcon,
  LaptopIcon,
  MonitorIcon,
  TelevisionSimpleIcon,
  type Icon,
} from "@phosphor-icons/react";
import type { DeviceType } from "./types";

/** The fixed icon set a device can use. No emoji or uploads. */
export const deviceIcons: { type: DeviceType; label: string; icon: Icon }[] = [
  { type: "desktop", label: "Desktop", icon: DesktopIcon },
  { type: "laptop", label: "Laptop", icon: LaptopIcon },
  { type: "server", label: "Server", icon: HardDrivesIcon },
  { type: "mini-pc", label: "Mini PC", icon: CpuIcon },
  { type: "monitor", label: "Monitor", icon: MonitorIcon },
  { type: "tv", label: "TV", icon: TelevisionSimpleIcon },
  { type: "console", label: "Console", icon: GameControllerIcon },
  { type: "tablet", label: "Tablet", icon: DeviceTabletIcon },
  { type: "phone", label: "Phone", icon: DeviceMobileIcon },
  { type: "vm", label: "VM", icon: CloudIcon },
];

export function deviceIcon(type: DeviceType): Icon {
  return deviceIcons.find((d) => d.type === type)?.icon ?? DesktopIcon;
}

// File manager icons: by drive or known-folder name, and by file extension.
import {
  FileArchiveIcon, FileAudioIcon, FileCodeIcon, FileIcon, FileImageIcon, FilePdfIcon, FileTextIcon, FileVideoIcon,
  FolderIcon, FolderOpenIcon, HardDriveIcon, ImageIcon, MusicNotesIcon, VideoIcon, DownloadSimpleIcon,
} from "@phosphor-icons/react";

const fileKinds: [RegExp, Icon][] = [
  [/\.(png|jpe?g|gif|webp|bmp|svg|ico|heic|avif|tiff?)$/i, FileImageIcon],
  [/\.(mp4|mkv|mov|avi|webm|wmv|m4v)$/i, FileVideoIcon],
  [/\.(mp3|wav|flac|ogg|m4a|aac|opus|wma)$/i, FileAudioIcon],
  [/\.(zip|7z|rar|tar|gz|tgz|bz2|xz|iso|cab)$/i, FileArchiveIcon],
  [/\.pdf$/i, FilePdfIcon],
  [/\.(txt|md|log|rtf|docx?|odt|csv)$/i, FileTextIcon],
  [/\.(js|jsx|ts|tsx|json|html?|css|rs|py|go|java|c|h|cpp|cs|sh|ps1|bat|ya?ml|toml|xml|sql)$/i, FileCodeIcon],
];

/** The icon for a file, from its extension. */
export function fileTypeIcon(name: string): Icon {
  return fileKinds.find(([pattern]) => pattern.test(name))?.[1] ?? FileIcon;
}

/** The icon for a drive or a known folder at the top of the file manager. */
export function rootIcon(name: string): Icon {
  if (/^[a-z]:/i.test(name)) return HardDriveIcon;
  switch (name.toLowerCase()) {
    case "desktop": return DesktopIcon;
    case "downloads": return DownloadSimpleIcon;
    case "pictures": return ImageIcon;
    case "music": return MusicNotesIcon;
    case "videos": return VideoIcon;
    default: return FolderOpenIcon;
  }
}

export const folderIcon: Icon = FolderIcon;
