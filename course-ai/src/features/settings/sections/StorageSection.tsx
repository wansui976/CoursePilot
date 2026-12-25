import { useTranslation } from "react-i18next";
import { Button } from "@/ui/button";
import { DatabaseBackupAction } from "@/features/settings/DatabaseBackupAction";
import { FIELD, Group, Row, StackRow } from "@/features/settings/primitives";
import type { SettingsForm } from "@/features/settings/useSettingsForm";
import { isMobile } from "@/lib/platform";
import { MobileStorage } from "./MobileStorage";

/** 存储位置与数据备份。 */
export function StorageSection({ form }: { form: SettingsForm }) {
  const { t } = useTranslation();
  const {
    root,
    pickRoot,
    clearRoot,
  } = form;

  return (
    <>
      {isMobile() ? (
        <MobileStorage />
      ) : (
        <Group
          header={t("settings.storage.title")}
          hint={t("settings.storage.footnote")}
        >
          <StackRow label={t("settings.storage.defaultRoot")} htmlFor="storage-default-root">
            <div className="flex items-center gap-2">
              <input id="storage-default-root" className={FIELD} value={root} readOnly placeholder={t("settings.storage.notSet")} />
              <Button size="sm" variant="outline" onClick={pickRoot}>
                {t("settings.storage.select")}
              </Button>
              {root && (
                <Button size="sm" variant="ghost" onClick={() => void clearRoot()}>
                  {t("settings.storage.clear")}
                </Button>
              )}
            </div>
          </StackRow>
        </Group>
      )}
      <Group
        header={t("settings.storage.security")}
        hint={t("settings.storage.securityFootnote")}
      >
        <Row
          label={t("backup.label")}
          hint={t("backup.hint")}
        >
          <DatabaseBackupAction />
        </Row>
      </Group>
    </>
  );
}
