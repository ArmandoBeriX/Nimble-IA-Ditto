import { JSXElement, createSignal } from "solid-js";
import { ModalProps, modalStore } from "../../lib/modal-store";
import Button, { ButtonProps } from "../ui/Button";
import { store } from "../../app";
import RecordSet from "../fields/RecordSet";
import createFormController from "../fields/form-controller";
import Icon from "../ui/icon/Icon";
import WithTooltip from "../ui/tooltip/WithTooltip";
import { FormItem, FormItemItem } from "../../constants/table-defs";
import { toast } from "../../lib/toast";

export default function RecordButtonCreate(props: {
  tableIdentifier: string;
  template?: string | FormItemItem;
  children?: string | JSXElement;
  buttonProps?: ButtonProps;
  modalProps?: Partial<ModalProps>;
  initialValues?: Record<string, any> | (() => Record<string, any>);
}): JSXElement {
  const initialValues = typeof props.initialValues === 'function' ? props.initialValues?.() : props.initialValues || {};
  const recordName = store.getTable(props.tableIdentifier)?.name || props.tableIdentifier;

  const rememberKey = `remember_create_form_${props.tableIdentifier}`;

  const [loading, setLoading] = createSignal(false);
  const table = store.getTable(props.tableIdentifier)!;

  const openCreateRecord = async () => {
    const formController = createFormController();

    const rememberSession = store.watchSession(rememberKey);
    const [remember, setRemember] = createSignal<boolean>(!!rememberSession());

    const template = typeof props.template === 'object' ? props.template :
      (await store.query<FormItem>('forms', props.template ? { id: props.template } : { default: 1, tableIdentifier: props.tableIdentifier }, {
        includes: {
          formItems: { tableSource: 'form_items', foreignKey: 'form_id', options: { order: [['position', 'ASC']] } }
        }
      }))?.[0];

    let modalId: string;
    modalId = modalStore.openModal({
      ...template?.modalProps,
      ...props.modalProps,
      color: table.color,
      title: () => <div class="flex items-center gap-1"><Icon name={table.icon || 'db-entity'} size={24} /> <span>{`Crear ${recordName}`}</span></div>,
      size: "md",
      closeOnOverlayClick: false,
      children: () => (
        <RecordSet template={template} tableIdentifier={props.tableIdentifier} formController={formController} record={initialValues} />
      ),
      footer: () => (
        <>
          {/* Izquierda */}
          <div class="footer-left">
            <label class="checkbox-gohst">
              <input
                type="checkbox"
                checked={remember()}
                disabled={loading()}
                onChange={(e) => {
                  store.setSession(
                    rememberKey,
                    e.currentTarget.checked,
                  );
                  setRemember(e.currentTarget.checked)
                }}
              />
              <span style="color: #808080" title="Al abrir un nuevo formulario recordará estos valores">
                Recordar formulario
              </span>
            </label>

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
                  const valid = await formController.validate();
                  if (!valid) return;

                  const formData = formController.getValues()
                  await store.insert(
                    props.tableIdentifier,
                    formData
                  );
                  toast.success(`Se creó ${recordName} correctamente.`);
                  props.modalProps?.onConfirm?.(formData)

                  if (!remember()) {
                    formController.reset();
                  }
                  modalStore.closeModal(modalId);
                } catch (e: any) {
                  toast.error(
                    <div>
                      <div class="font-semibold">No se pudo eliminar {recordName}.</div>
                      {e ? <div class="text-xs text-gray-500 mt-1">{e.message}</div> : ''}
                    </div>
                  );
                  console.error("Create record failed", e);
                } finally {
                  setLoading(false);
                }
              }}
            >
              Crear
            </Button>
          </div>
        </>
      ),
    });
  };

  return (
    <WithTooltip tooltip={`Añadir ${recordName}`}>
      <Button
        size="sm"
        variant="ghost"
        onClick={openCreateRecord}
        loading={loading()}
        disabled={loading()}
        {...props.buttonProps}
      >
        {props.children || props.buttonProps?.text || <Icon name="add" />}
      </Button>
    </WithTooltip>
  );
}