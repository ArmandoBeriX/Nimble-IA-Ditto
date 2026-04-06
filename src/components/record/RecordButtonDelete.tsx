import { JSXElement, Show, createSignal, onCleanup } from "solid-js";
import { ModalProps, modalStore } from "../../lib/modal-store";
import Button, { ButtonProps } from "../ui/Button";
import { store } from "../../app";
import { recordDysplay } from '../utils/FormatInterpreter';
import Icon from "../ui/icon/Icon";
import WithTooltip from "../ui/tooltip/WithTooltip";
import { toast } from "../../lib/toast";

export default function RecordButtonDelete(props: {
  tableIdentifier: string;
  id: string;
  children?: string | JSXElement;
  skipConfirmation?: boolean;
  buttonProps?: ButtonProps;
  modalProps?: Partial<ModalProps>;
}): JSXElement {
  const table = store.getTable(props.tableIdentifier)!
  const tableName = table?.name || props.tableIdentifier;
  let mounted = true
  const [dysplay, setDysplay] = createSignal<(() => string | JSXElement)>(() => props.id);

  store.query(props.tableIdentifier, { id: props.id }).then((records) => {
    if (mounted && records && records.length > 0) {
      const rec = records[0];
      if (table) {
        setDysplay(() => () => recordDysplay(table, rec))
      }
    }
  });

  const skipKey = `skip_delete_confirmation_${props.tableIdentifier}`;

  const skipConfirm = store.watchSession(skipKey);

  const [loading, setLoading] = createSignal(false);

  const doDelete = async () => {
    const displayValue = dysplay()();
    const displayDescription = typeof displayValue === "string" ? displayValue : props.id;
    try {
      setLoading(true);
      await store.delete(props.tableIdentifier, props.id);
      toast.success(`Se eliminó ${tableName} correctamente.`);
      props.modalProps?.onConfirm?.(true)
    } catch (e: any) {
      toast.error(
        <div>
          <div class="font-semibold">No se pudo eliminar {tableName}.</div>
          {e ? <div class="text-xs text-gray-500 mt-1">{e.message}</div> : ''}
        </div>
      );
      throw e;
    } finally {
      setLoading(false);
    }
  };

  onCleanup(() => {
    mounted = false
  })

  const openDeleteRecord = () => {
    // ✅ si la sesión indica no confirmar → eliminar directo
    if (skipConfirm()) {
      doDelete().catch((error) => {
        console.error("Delete record failed", error);
      });
      return;
    }

    let remember = props.skipConfirmation ?? false;

    const modalId = modalStore.openModal({
      ...props.modalProps,
      color: table.color,
      title: () => <div class="flex items-center gap-1"><Icon name={table.icon || 'db-entity'} size={24} /> <span>{`Confirmar Eliminar`}</span></div>,
      size: "sm",
      children: () => (
        <>
          <p>¿Está seguro de eliminar este {tableName.toLowerCase()}?:</p>
          <strong class="flex py-3">{dysplay()()}</strong>
        </>
      ),
      footer: () => (
        <>
          <div class="footer-left">
            <label class="checkbox-gohst">
              <input
                type="checkbox"
                onChange={(e) => (remember = e.currentTarget.checked)}
              />
              Saltar confirmación por 3 minutos
            </label>
          </div>

          <Button
            variant="secondary"
            onClick={() => modalStore.closeModal(modalId)}
            disabled={loading()}
          >
            Cancelar
          </Button>
          <Button
            variant="danger"
            loading={loading()}
            disabled={loading()}
            onClick={async () => {
              if (remember) {
                store.setSession(skipKey, true, 0, 3 * 60 * 1000);
              }

              await doDelete();
              modalStore.closeModal(modalId);
            }}
          >
            Eliminar
          </Button>
        </>
      ),
    });
  };

  return (
    <WithTooltip tooltip={<>Eliminar {tableName}{skipConfirm() ? <span class="text-red-400">{" (sin confirmación)"}</span> : ""}</>}>
      <Button
        hasConfirm={!skipConfirm()}
        size="sm"
        variant="ghost"
        onClick={openDeleteRecord}
        loading={loading()}
        disabled={loading()}
        {...props.buttonProps}
      >
        {props.children || props.buttonProps?.text || <Icon name="del" stroke="darkred" />}
      </Button>
    </WithTooltip>
  );
}