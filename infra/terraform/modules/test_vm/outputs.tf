output "vm_name" {
  description = "Name of the private IAP-accessible Antigravity CLI test VM."
  value       = google_compute_instance.agy_test_vm.name
}

output "vm_zone" {
  description = "Compute Engine zone of the private Antigravity CLI test VM."
  value       = google_compute_instance.agy_test_vm.zone
}

output "vm_internal_ip" {
  description = "Private VPC IPv4 address of the Antigravity CLI test VM."
  value       = google_compute_instance.agy_test_vm.network_interface[0].network_ip
}

output "vm_self_link" {
  description = "Self-link of the private Antigravity CLI test VM."
  value       = google_compute_instance.agy_test_vm.self_link
}
