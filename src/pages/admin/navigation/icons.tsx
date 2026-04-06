import TableList from "../../../sections/TableList";

export default function NavigationPage() {

  return <>
    <TableList header={true} tableIdentifier="icons" defaultColumns={['id', 'description', 'fill', 'stroke']} order={[['name', 'ASC']]} />
  </>
}