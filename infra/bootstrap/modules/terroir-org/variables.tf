# For non-secret defaults only. Never attach tenant input to bootstrap.
variable "variable_sets" {
  type = map(object({
    projects   = optional(set(string), [])
    workspaces = optional(set(string), [])
    env        = optional(map(string), {})
    terraform  = optional(map(string), {})
  }))
  default = {}
  validation {
    condition = alltrue([for s in values(var.variable_sets) :
      alltrue([for p in s.projects : contains(keys(var.projects), p)])
      && alltrue([for w in s.workspaces : contains(keys(var.workspaces), w)])
    ])
    error_message = "Only declared tenant projects and workspaces can consume these variables."
  }
}

resource "tfe_variable_set" "set" {
  for_each     = var.variable_sets
  name         = each.key
  organization = var.organization
  global       = false
}

resource "tfe_project_variable_set" "project" {
  for_each = merge([for name, s in var.variable_sets : {
    for p in s.projects : "${name}/${p}" => { name = name, project = p }
  }]...)
  variable_set_id = tfe_variable_set.set[each.value.name].id
  project_id      = tfe_project.project[each.value.project].id
}

resource "tfe_workspace_variable_set" "workspace" {
  for_each = merge([for name, s in var.variable_sets : {
    for w in s.workspaces : "${name}/${w}" => { name = name, workspace = w }
  }]...)
  variable_set_id = tfe_variable_set.set[each.value.name].id
  workspace_id    = tfe_workspace.tenant[each.value.workspace].id
}

resource "tfe_variable" "defaults" {
  for_each = merge([for name, s in var.variable_sets :
    merge([for category in ["env", "terraform"] : {
      for key, value in s[category] : "${name}/${category}/${key}" => {
        name = name, category = category, key = key, value = value
      }
    }]...)
  ]...)
  variable_set_id = tfe_variable_set.set[each.value.name].id
  category        = each.value.category
  key             = each.value.key
  value           = each.value.value
}
