import TableList from "../../sections/TableList";

export default function UsersPage() {
  return <>
    <TableList header={"Gestión de Usuarios"} tableIdentifier="users" defaultColumns={['firstname', 'lastname', 'email', 'status', 'admin']} order={[['firstname','ASC'], ['lastname', 'ASC']]} />
  </>
}