import { useRef, useState } from "react";
import { ModalDrawer } from "../ui/ModalDrawer";
import { useTranslation } from "../../i18n";
import { useRealEstatePropertyAccounts } from "../../queries/hooks";
import { useCreateRealEstatePlaceMutation } from "../../queries/mutations";
import { Button, Field, Input } from "@crfrsr/ui";
import { EMPTY_DFL2_DRAFT, RealEstateDfl2Fields, dfl2BodyFromDraft, type Dfl2Draft } from "./RealEstateDfl2Fields";

function slugFromLabel(label: string): string {
  return label
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

type Props = {
  open: boolean;
  onClose: () => void;
};

/**
 * Create a tracked place (rental or owned). Owned places pick their net-worth property
 * account so the mortgage ledger rows attach automatically.
 */
export function RealEstateAddPlaceModal({ open, onClose }: Props) {
  const { t } = useTranslation();
  const [label, setLabel] = useState("");
  const [slug, setSlug] = useState("");
  // Whether the slug was typed by hand (then a label change leaves it alone); read only in handlers.
  const slugTouchedRef = useRef(false);
  const [activeFrom, setActiveFrom] = useState("");
  const [activeTo, setActiveTo] = useState("");
  const [propertyAccountId, setPropertyAccountId] = useState<string>("");
  const [dfl2, setDfl2] = useState<Dfl2Draft>(EMPTY_DFL2_DRAFT);
  const [inputError, setInputError] = useState<string | null>(null);
  const { data: propertyData } = useRealEstatePropertyAccounts(open);
  const createMutation = useCreateRealEstatePlaceMutation();

  const err = inputError ?? (createMutation.error instanceof Error ? createMutation.error.message : null);

  const handleLabelChange = (value: string) => {
    setLabel(value);
    if (!slugTouchedRef.current) setSlug(slugFromLabel(value));
  };

  const handleCreate = async () => {
    let dfl2Body: ReturnType<typeof dfl2BodyFromDraft>;
    try {
      dfl2Body = dfl2BodyFromDraft(dfl2);
    } catch (e) {
      setInputError(e instanceof Error ? e.message : String(e));
      return;
    }
    setInputError(null);
    await createMutation.mutateAsync({
      ...dfl2Body,
      slug,
      label,
      active_from: activeFrom.trim() || null,
      active_to: activeTo.trim() || null,
      property_account_id: propertyAccountId ? Number(propertyAccountId) : null,
    });
    setLabel("");
    setSlug("");
    slugTouchedRef.current = false;
    setActiveFrom("");
    setActiveTo("");
    setPropertyAccountId("");
    setDfl2(EMPTY_DFL2_DRAFT);
    onClose();
  };


  return (
    <ModalDrawer
      open={open}
      onClose={onClose}
      title={t("expenses.realEstate.addPlaceModalTitle")}
      closeAriaLabel={t("expenses.realEstate.linkModalClose")}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-6)", maxWidth: "26rem" }}>
        <Field label={t("expenses.realEstate.placeLabelField")}>
          <Input type="text" value={label} onChange={(e) => handleLabelChange(e.target.value)} />
        </Field>
        <Field label={t("expenses.realEstate.placeSlugField")}>
          <Input
            type="text"
            value={slug}
            onChange={(e) => {
              slugTouchedRef.current = true;
              setSlug(e.target.value);
            }}
          />
        </Field>
        <div style={{ display: "flex", gap: "var(--space-6)" }}>
          <Field label={t("expenses.realEstate.placeFromField")} style={{ flex: 1 }}>
            <Input
              type="text"
              inputMode="numeric"
              placeholder="2026-01"
              value={activeFrom}
              onChange={(e) => setActiveFrom(e.target.value)}
            />
          </Field>
          <Field label={t("expenses.realEstate.placeToField")} style={{ flex: 1 }}>
            <Input
              type="text"
              inputMode="numeric"
              placeholder=""
              value={activeTo}
              onChange={(e) => setActiveTo(e.target.value)}
            />
          </Field>
        </div>
        <Field label={t("expenses.realEstate.placePropertyField")}>
          <select value={propertyAccountId} onChange={(e) => setPropertyAccountId(e.target.value)}>
            <option value="">{t("expenses.realEstate.placePropertyNone")}</option>
            {(propertyData?.accounts ?? []).map((a) => (
              <option key={a.id} value={String(a.id)}>
                {a.name}
              </option>
            ))}
          </select>
        </Field>
        <RealEstateDfl2Fields value={dfl2} onChange={setDfl2} />
        {err ? <p className="error">{err}</p> : null}
        <div>
          <Button
            disabled={createMutation.isPending || !label.trim() || !slug.trim()}
            onClick={() => void handleCreate()}
          >
            {createMutation.isPending
              ? t("common.loading")
              : t("expenses.realEstate.placeCreate")}
          </Button>
        </div>
      </div>
    </ModalDrawer>
  );
}
