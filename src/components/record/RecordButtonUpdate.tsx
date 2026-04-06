import { JSXElement, createMemo, createSignal } from "solid-js";
import { ModalProps, modalStore } from "../../lib/modal-store";
import Button, { ButtonProps, Spinner } from "../ui/Button";
import { store } from "../../app";
import RecordSet from "../fields/RecordSet";
import RecordSkeletonLoader from "./RecordSkeletonLoader";
import createFormController from "../fields/form-controller";
import Icon from "../ui/icon/Icon";
import WithTooltip from "../ui/tooltip/WithTooltip";
import { unwrapSignal, useRecordQuery } from "../../hooks/useRecords";
import { FormItem, FormItemItem } from "../../constants/table-defs";
import { renderLabelFromTemplate, renderLabelToString } from "../utils/FormatInterpreter";
import { toast } from "../../lib/toast";

export default function RecordButtonUpdate(props: {
  tableIdentifier: string;
  id: string;
  template?: string | FormItemItem;
  children?: string | JSXElement;
  buttonProps?: ButtonProps;
  modalProps?: Partial<ModalProps>;
}): JSXElement {
  const table = store.getTable(props.tableIdentifier)!;
  const tableName = table?.name || props.tableIdentifier;

  const [loading, setLoading] = createSignal(false); // loading de botón
  const formController = createFormController();

  const DisplayTitle = (titleProps: { record?: any }) => (
    <div class="flex items-center gap-1">
      <Icon name={table.icon || 'db-entity'} size={24} />
      <div class="flex gap-2">
        {`Editar ${tableName}`}
        {titleProps.record ? (
          <>
            <span class="text-gray-400">-</span>
            <span class="italic">{unwrapSignal(renderLabelFromTemplate(table.formatSelected, titleProps.record))}</span>
          </>
        ) : (
          <Spinner />
        )}
      </div>
    </div>
  );

  const openUpdateRecord = async () => {
    // Abrimos modal inmediatamente con "Cargando..."
    // TODO usar esqueleto de loading a partir de tableIdentifer.
    const modalId = modalStore.openModal({
      color: table.color,
      title: () => <DisplayTitle />,
      children: () => <RecordSkeletonLoader tableIdentifier={props.tableIdentifier} />,
      footer: () => (
        <Button variant="secondary" onClick={() => modalStore.closeModal(modalId)}>
          Cancelar
        </Button>
      ),
    });

    let errorEl: HTMLElement;
    const [errors, setErrors] = createSignal<Array<string>>([])
    try {
      // TODO, usar useRecordQuery, para que este actualizado por si cambia mientras estoy
      // Cargar record
      const firstLoad = (await store.query(props.tableIdentifier, { id: props.id }))?.[0];
      const { data } = useRecordQuery(props.tableIdentifier, { id: props.id })
      const record = createMemo(() => {
        return data[0] || firstLoad; //fix
      })
      const itemName = renderLabelToString(table.formatSelected, record())

      // const template = typeof props.template === 'object' ? props.template : (await store.query('form_items', {[props.template ? 'template_id' : 'form_id.default']: props.template || 1}))?.[0];
      const template = typeof props.template === 'object' ? props.template :
        (await store.query<FormItem>('forms', props.template ? { id: props.template } : { default: 1, tableIdentifier: props.tableIdentifier }, {
          includes: {
            formItems: { tableSource: 'form_items', foreignKey: 'form_id', options: { order: [['position', 'ASC']] } }
          }
        }))?.[0];

      if (!record()) throw new Error("Record not found");

      // Actualizar modal con RecordSet y footer activo
      modalStore.updateModal(modalId, {
        ...template?.modalProps,
        ...props.modalProps,
        title: () => <DisplayTitle record={record()} />,
        children: () => (
          <>
            <div ref={el => errorEl = el} style={{ display: errors().length === 0 ? "none" : "" }} class="flash error">{errors().join("\n")}</div>
            <RecordSet template={template} record={record()} tableIdentifier={props.tableIdentifier} formController={formController} />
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

                    const formData = formController.getValues();

                    await store.update(props.tableIdentifier, {
                      ...formData,
                      id: props.id,
                    });
                    toast.success(`Se actualizó ${tableName} correctamente.`);
                    props.modalProps?.onConfirm?.({ ...record(), ...formData })

                    formController.reset();
                    modalStore.closeModal(modalId);
                  } catch (e: any) {
                    toast.error(
                      <div>
                        <div class="font-semibold">No se pudo eliminar {tableName}.</div>
                        {e ? <div class="text-xs text-gray-500 mt-1">{e.message}</div> : ''}
                      </div>
                    );
                    setErrors([e.message])
                    errorEl.scrollIntoView({
                      behavior: "smooth",
                      block: "start",
                    });
                    console.error("Update record failed", e);
                  } finally {
                    setLoading(false);
                  }
                }}
              >
                Guardar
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

  return (
    <WithTooltip tooltip={`Editar ${tableName}`}>
      <Button
        size="sm"
        variant="ghost"
        onClick={openUpdateRecord}
        loading={loading()}
        disabled={loading()}
        {...props.buttonProps}
      >
        {props.children || props.buttonProps?.text || <Icon name="edit" stroke="currentColor" />}
      </Button>
    </WithTooltip>
  );
}