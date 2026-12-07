-- Quien no tiene un rol en la sede (un administrador de la compañía) también se cambia de sede: se mueve su
-- sede base y no hay roles que mover, así que la lista de roles del traslado puede quedar vacía.
ALTER TABLE app.site_transfer DROP CONSTRAINT site_transfer_roles;
