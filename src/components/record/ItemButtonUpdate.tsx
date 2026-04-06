import { JSXElement, createMemo, createSignal } from "solid-js";
import { ModalProps, modalStore } from "../../lib/modal-store";
import Button, { ButtonProps } from "../ui/Button";
import { store } from "../../app";
import RecordSet from "../fields/RecordSet";
import RecordSkeletonLoader from "./RecordSkeletonLoader";
import createFormController from "../fields/form-controller";
import Icon from "../ui/icon/Icon";
import WithTooltip from "../ui/tooltip/WithTooltip";
import { MaybeSignal, unwrapSignal, useRecordQuery } from "../../hooks/useRecords";
import { TableField, TableRecord } from "../../types/schema";
import { FormItem } from "../../constants/table-defs";

export default function ItemButtonUpdate(props: {
  record: Record<string, any>;
  tableIdentifier: string;
  onSave: (data: any) => void;
  controller?: { openModal?: (data: any) => void }
  template?: string | Partial<FormItem>;
  children?: string | JSXElement;
  buttonProps?: ButtonProps;
  modalProps?: Partial<ModalProps>;
}): JSXElement {
  const [loading, setLoading] = createSignal(false); // loading de botón
  const formController = createFormController();
  const table = store.getTable(props.tableIdentifier)!

  const openUpdateItem = async (data: any = {}) => {
    // Abrimos modal inmediatamente con "Cargando..."
    // TODO usar esqueleto de loading a partir de tableIdentifer.
    const modalId = modalStore.openModal({
      ...props.modalProps,
      color: table.color,
      title: () => <div class="flex items-center gap-1"><Icon name={table.icon || 'db-entity'} size={24} /> <span>{`Editar ${table.name}`}</span></div>,
      children: () => (
        <div class="p-6 min-h-[200px] flex items-center justify-center">
          <div class="flex flex-col items-center gap-3">
            <div class="animate-spin rounded-full h-8 w-8 border-2 border-blue-500 border-t-transparent"></div>
            <p class="text-sm text-gray-500">Cargando formulario...</p>
          </div>
        </div>
      ),
      footer: () => (
        <Button variant="secondary" onClick={() => modalStore.closeModal(modalId)}>
          Cancelar
        </Button>
      ),
    });

    let errorEl: HTMLElement;
    const [errors, setErrors] = createSignal<Array<string>>([])
    try {
      // Actualizar modal con RecordSet y footer activo
      const record = () => {
        return { ...props.record, ...data }
      }

      const template = typeof props.template === 'object' ? props.template :
        (await store.query<FormItem>('forms', props.template ? { id: props.template } : { default: 1, tableIdentifier: props.tableIdentifier }, {
          includes: {
            formItems: { tableSource: 'form_items', foreignKey: 'form_id', options: { order: [['position', 'ASC']] } }
          }
        }))?.[0];

      modalStore.updateModal(modalId, {
        ...template?.modalProps,
        ...props.modalProps,
        children: () => (
          <>
            <div ref={el => errorEl = el} style={{ display: errors().length === 0 ? "none" : "" }} class="flash error">{errors().join("\n")}</div>
            <RecordSet tableIdentifier={props.tableIdentifier} template={template} record={record()} formController={formController} />
          </>
        ),
        footer: () => (
          <>
            {/* Izquierda */}
            <div class="footer-left">
              <Button
                variant="ghost"
                disabled={loading()}
                onClick={() => formController.reset()}
              >
                Reset
              </Button>
            </div>

            {/* Derecha */}
            <div class="footer-right">
              <Button
                variant="secondary"
                disabled={loading()}
                onClick={() => modalStore.closeModal(modalId)}
              >
                Cancelar
              </Button>

              <Button
                loading={loading()}
                disabled={loading()}
                onClick={async () => {
                  setLoading(true);
                  try {
                    setErrors([])
                    const valid = await formController.validate();
                    if (!valid) return;
                    const formData = { ...record(), ...formController.getValues() };
                    props.onSave(formData);
                    props.modalProps?.onConfirm?.(formData)
                    formController.reset();
                    modalStore.closeModal(modalId);
                  } catch (e: any) {
                    setErrors([e.message])
                    errorEl.scrollIntoView({
                      behavior: "smooth",
                      block: "start",
                    });
                    console.error("Update item failed", e);
                  } finally {
                    setLoading(false);
                  }
                }}
              >
                Aceptar
              </Button>
            </div>
          </>
        ),
      });
    } catch (e) {
      console.error("Failed to load record", e);
      modalStore.closeModal(modalId);
    }
  };

  if (props.controller) {
    props.controller.openModal = (data: any) => openUpdateItem(data).then() // Para poder abrir el modal desde el exterior.
  }

  return (
    <WithTooltip tooltip={unwrapSignal(props.modalProps?.title) || `Editar`}>
      <Button
        size="sm"
        variant="ghost"
        onClick={openUpdateItem}
        loading={loading()}
        disabled={loading()}
        {...props.buttonProps}
      >
        {props.children || props.buttonProps?.text || <Icon name="edit" stroke="currentColor" />}
      </Button>
    </WithTooltip>
  );
}
