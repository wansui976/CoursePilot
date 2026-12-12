import {
  Brackets,
  Camera,
  Clock,
  Crop,
  Heading1,
  Heading2,
  Heading3,
  List,
  ListChecks,
  ListOrdered,
  type LucideIcon,
  Minus,
  Quote,
  Sigma,
  SquareCode,
  Table,
} from "lucide-react";
import type { SlashCommandId } from "./slashCommands";

const ICONS: Record<SlashCommandId, LucideIcon> = {
  h1: Heading1,
  h2: Heading2,
  h3: Heading3,
  bullet: List,
  ordered: ListOrdered,
  task: ListChecks,
  quote: Quote,
  code: SquareCode,
  math: Sigma,
  table: Table,
  divider: Minus,
  stamp: Clock,
  frame: Camera,
  region: Crop,
  link: Brackets,
};

/** `/` 菜单每行前面的图标，和格式条上同一个。 */
export function SlashIcon({ id }: { id: SlashCommandId }) {
  const Icon = ICONS[id];
  return <Icon className="h-4 w-4" aria-hidden />;
}
