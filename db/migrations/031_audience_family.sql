-- Занятие, на которое приходят семьёй: и дети, и взрослые вместе.
-- Пряничные домики собирают вдвоём и втроём, и цена там за человека, а
-- не за ребёнка, — значит и записывать нужно обоих. Раньше группа была
-- либо детская, либо взрослая, и половина семьи в журнал не попадала.
alter table studio_groups drop constraint if exists studio_groups_audience_check;
alter table studio_groups add constraint studio_groups_audience_check
  check (audience in ('kids', 'adults', 'family'));
