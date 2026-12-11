import styles from "./LinkBadge.module.scss";

// Marks a link (symlink, junction) like Explorer's shortcut arrow, over the bottom left of the
// item's icon or thumbnail. The list and the grid size it from their own preview size.
export default function LinkBadge() {
  return <span className={styles.linkBadge} data-link-badge aria-hidden />;
}
