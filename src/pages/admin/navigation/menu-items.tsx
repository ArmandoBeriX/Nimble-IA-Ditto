import TableList from "../../../sections/TableList";

export default function NavigationPage() {

  return <>
    <TableList header={true} tableIdentifier="menu_items" order={[['position', 'ASC']]} includes={{interface_id: {}}} defaultColumns={['icon', 'name', 'description', "interface_id"]} />
  </>
}